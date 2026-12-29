import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { LinuxUserProvisioner, PiService } from "@di/core";
import { ChannelLifecycleManager } from "../channels/channel-manager.js";
import { resolveEffectiveDataDir } from "../config/cli-defaults.js";
import { defaultEnvFilePath, loadEffectiveEnv, parseEnvFile } from "../config/env-file.js";
import {
  loadServiceConfig,
  resolveFeishuInstanceProfile,
  resolveServicePaths,
  type ServiceConfig,
  type ServiceConfigInput,
} from "../config/service-config.js";
import { resolveDaemonExecArgs } from "../service/service-manager.js";
import { LocalControlServer } from "../service/local-control.js";

interface DaemonOptions {
  dataDir?: string;
  config?: string;
  envFile?: string;
  maxPendingOperationsPerUser?: number;
}

function integer(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new Error("必须是 1 到 100 的整数。");
  return parsed;
}

function syncLoadedEnvToProcess(
  baseEnv: NodeJS.ProcessEnv,
  previousApplied: Set<string>,
  nextEnv: NodeJS.ProcessEnv,
  nextLoadedKeys: string[],
): Set<string> {
  const nextSet = new Set(nextLoadedKeys);
  for (const key of previousApplied) {
    if (!nextSet.has(key)) {
      if (key in baseEnv) process.env[key] = baseEnv[key];
      else delete process.env[key];
    }
  }
  for (const key of nextLoadedKeys) {
    process.env[key] = nextEnv[key];
  }
  return nextSet;
}

/**
 * 若 systemd 已通过 EnvironmentFile=-daemon.env 预注入了环境变量，这些键会污染 baseEnv，
 * 导致后续 SIGHUP 热重载无法覆盖或清除已修改的凭据。启动时将与 env 文件初始值完全一致的键
 * 标记为“由 env 文件托管”，从而允许 SIGHUP 完整生效，同时仍保留管理员显式覆写的进程变量。
 */
async function stripEnvFileManagedKeys(
  baseEnv: NodeJS.ProcessEnv,
  options: { dataDir?: string; envFile?: string },
): Promise<void> {
  const filePath = options.envFile
    ? resolve(options.envFile)
    : defaultEnvFilePath(resolveEffectiveDataDir(options.dataDir, baseEnv));
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return;
  }
  let parsed: Record<string, string>;
  try {
    parsed = parseEnvFile(content);
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parsed)) {
    const current = baseEnv[key];
    if (current === undefined) continue;
    if (
      current === value ||
      // systemd EnvironmentFile= 不会剥离行内 # 注释，兼容识别被其带入的原始行值
      (current.startsWith(value) && /^\s+#/.test(current.slice(value.length)))
    ) {
      delete baseEnv[key];
    }
  }
}

async function runDaemon(input: ServiceConfigInput & { envFile?: string }): Promise<void> {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  await stripEnvFileManagedKeys(baseEnv, { dataDir: input.dataDir, envFile: input.envFile });
  const initialEnv = await loadEffectiveEnv({ dataDir: input.dataDir, envFile: input.envFile }, baseEnv);
  let appliedEnvKeys = syncLoadedEnvToProcess(baseEnv, new Set(), initialEnv.env, initialEnv.loadedKeys);
  if (initialEnv.path) {
    const source = initialEnv.explicit ? "已加载环境文件" : "已自动加载默认环境文件";
    console.log(`[daemon] ${source}: ${initialEnv.path}（${initialEnv.loadedKeys.length} 项）`);
  }

  const { configPath } = resolveServicePaths(input, initialEnv.env);
  let currentConfig: ServiceConfig = await loadServiceConfig(input, initialEnv.env);

  let localControl: LocalControlServer | null = null;
  let osUserIsolation;
  if (currentConfig.isolation.mode === "os-user") {
    const provisioner = new LinuxUserProvisioner({ settings: currentConfig.isolation });
    const prereq = provisioner.checkPrerequisites();
    if (!prereq.ok) {
      throw new Error(`无法以 Linux 系统用户隔离模式 (os-user) 启动 daemon：\n- ${prereq.errors.join("\n- ")}`);
    }
    for (const warning of prereq.warnings) {
      console.warn(`[daemon] 警告: ${warning}`);
    }
    osUserIsolation = {
      settings: currentConfig.isolation,
      execArgs: resolveDaemonExecArgs(),
      idleWorkerTimeoutMs: currentConfig.isolation.idleWorkerTimeoutMs,
      provisioner,
      onWorkerLog: (uid: string, line: string) => console.error(`[worker:${uid}] ${line}`),
      onProvisioned: () => {
        void localControl?.syncTokens();
      },
    };
  }

  const service = new PiService({
    dataDir: currentConfig.dataDir,
    maxPendingOperationsPerUser: currentConfig.agent.maxPendingOperationsPerUser,
    browser: currentConfig.browser,
    ...(osUserIsolation ? { osUserIsolation } : {}),
    resolveInstanceProfile: (platform, instanceId) => {
      if (platform !== "feishu") return undefined;
      return resolveFeishuInstanceProfile(
        currentConfig.dataDir,
        currentConfig.channels.feishu.instances[instanceId],
      );
    },
  });

  console.log(`[daemon] 数据目录: ${currentConfig.dataDir}`);
  console.log(`[daemon] 配置文件: ${configPath}`);
  console.log(
    currentConfig.isolation.mode === "os-user"
      ? `[daemon] 隔离模式: os-user（前缀 ${currentConfig.isolation.userPrefix}，家目录 ${currentConfig.isolation.homeBaseDir}，组 ${currentConfig.isolation.group}）`
      : "[daemon] 隔离模式: none（单进程轻量模式）",
  );
  const browserEnabledInstances = Object.entries(currentConfig.channels.feishu.instances)
    .filter(([, inst]) => inst.enabled && inst.browserEnabled === true)
    .map(([id]) => id);
  if (currentConfig.browser.enabled || browserEnabledInstances.length > 0) {
    const scopeText = currentConfig.browser.enabled
      ? "全局启用"
      : `按实例启用 (${browserEnabledInstances.join(", ")})`;
    const targetText =
      currentConfig.browser.mode === "remote"
        ? `remote (${currentConfig.browser.cdpUrl || "未配置 cdpUrl"})`
        : `local (空闲 ${Math.round(currentConfig.browser.idleTimeoutMs / 1000)}s 自动回收)`;
    console.log(`[daemon] 浏览器能力: ${scopeText} · ${targetText}`);
  }
  try {
    const modelStatus = await service.admin.getModelStatus();
    if (modelStatus.configError) {
      console.warn(`[daemon] 警告: 全局模型配置异常 — ${modelStatus.configError}`);
    } else if (modelStatus.availableModelsCount === 0) {
      console.warn("[daemon] 警告: 尚未配置可用的全局模型或凭据；用户需通过 /provider 自行配置，或由管理员执行 di admin 配置全局模型。");
    } else {
      const defaultInfo = modelStatus.defaultModel
        ? `，默认 ${modelStatus.defaultModel}${modelStatus.defaultModelValid && modelStatus.defaultModelAuthenticated ? "" : "（需检查）"}`
        : "";
      console.log(`[daemon] 全局模型就绪: ${modelStatus.availableModelsCount} 个可用模型${defaultInfo}`);
    }
  } catch (error) {
    console.warn(`[daemon] 警告: 无法检查全局模型状态: ${error instanceof Error ? error.message : String(error)}`);
  }

  const manager = new ChannelLifecycleManager((message, context) => service.handleChannelMessage(message, context));
  let started;
  try {
    started = await manager.startInitial(currentConfig, initialEnv.env);
  } catch (error) {
    await service.shutdown();
    throw error;
  }

  if (started.length === 0) {
    await service.shutdown();
    throw new Error(`没有启用的远程渠道。请先运行 di init --data-dir ${currentConfig.dataDir} 或 di channel feishu add <名称>。`);
  }

  localControl = new LocalControlServer({
    dataDir: currentConfig.dataDir,
    service,
    isolationMode: currentConfig.isolation.mode,
    onLog: (line) => console.warn(`[daemon] ${line}`),
  });
  try {
    await localControl.start();
    console.log(`[daemon] 本地控制面已就绪: ${localControl.paths.socketPath}`);
  } catch (error) {
    await manager.shutdownAll();
    await service.shutdown();
    throw error;
  }

  for (const channel of started) {
    console.log(`[daemon] 渠道已启动: ${channel.name}`);
  }
  console.log(`[daemon] 已就绪（PID ${process.pid}；发送 SIGHUP 可增量重载飞书实例配置）`);

  // 串行化 SIGHUP 热重载，确保连续重载不竞争，且异常时保留现有在线实例。
  let reloadChain = Promise.resolve();
  const reload = () => {
    reloadChain = reloadChain.then(async () => {
      console.log("[daemon] 收到 SIGHUP，正在增量重载配置与渠道…");
      try {
        const nextEnvLoaded = await loadEffectiveEnv({ dataDir: input.dataDir, envFile: input.envFile }, baseEnv);
        const nextConfig = await loadServiceConfig(input, nextEnvLoaded.env);
        if (nextConfig.isolation.mode !== currentConfig.isolation.mode) {
          console.warn("[daemon] 警告: 检测到 isolation.mode 变更，切换隔离模式需要执行 di service restart 重启守护进程。");
        }
        const prevConfig = currentConfig;
        const prevApplied = new Set(appliedEnvKeys);
        const prevEnvSnapshot = new Map<string, string | undefined>();
        for (const key of prevApplied) prevEnvSnapshot.set(key, process.env[key]);
        appliedEnvKeys = syncLoadedEnvToProcess(baseEnv, appliedEnvKeys, nextEnvLoaded.env, nextEnvLoaded.loadedKeys);
        currentConfig = nextConfig;
        let result;
        try {
          result = await manager.reconcile(nextConfig, nextEnvLoaded.env);
        } catch (reconcileError) {
          currentConfig = prevConfig;
          appliedEnvKeys = syncLoadedEnvToProcess(baseEnv, appliedEnvKeys, baseEnv, []);
          for (const [key, value] of prevEnvSnapshot) {
            if (value !== undefined) process.env[key] = value;
          }
          appliedEnvKeys = prevApplied;
          throw reconcileError;
        }
        await localControl?.syncTokens();
        const summary = [
          result.added.length ? `新增 ${result.added.join(",")}` : "",
          result.updated.length ? `重建 ${result.updated.join(",")}` : "",
          result.removed.length ? `停用 ${result.removed.join(",")}` : "",
          result.unchanged.length ? `保持不变 ${result.unchanged.join(",")}` : "",
        ].filter(Boolean).join("；") || "无活动渠道";
        console.log(`[daemon] 重载完成：${summary}`);
        for (const item of result.failed) {
          console.error(`[daemon] 重载渠道失败 ${item.name}: ${item.error}`);
        }
      } catch (error) {
        console.error(`[daemon] 重载失败（已保留现有渠道运行）: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  };

  if (process.platform !== "win32") {
    process.on("SIGHUP", reload);
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (process.platform !== "win32") process.off("SIGHUP", reload);
      console.log(`[daemon] 收到 ${signal}，正在退出…`);
      await reloadChain.catch(() => undefined);
      await localControl?.stop().catch(() => undefined);
      await manager.shutdownAll().catch(() => undefined);
      await service.shutdown().catch(() => undefined);
    })();
    return shutdownPromise;
  };
  process.once("SIGINT", () => void shutdown("SIGINT").finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown("SIGTERM").finally(() => process.exit(0)));
}

export function registerDaemonCommand(program: Command): void {
  program
    .command("daemon")
    .description("启动显式启用的远程渠道（支持 SIGHUP 增量热重载）")
    .option("--data-dir <path>", "数据目录")
    .option("--config <path>", "service.json 路径")
    .option("--env-file <path>", "启动前加载的环境变量文件（省略时自动加载 {dataDir}/config/daemon.env）")
    .option("--max-pending-operations-per-user <number>", "每用户执行中和等待操作上限", integer)
    .action(async function (this: Command, options: DaemonOptions) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      await runDaemon({
        dataDir: options.dataDir ?? globals.dataDir,
        configPath: options.config,
        envFile: options.envFile,
        maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
      });
    });
}
