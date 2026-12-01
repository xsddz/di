import { access, constants, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { PiService } from "@di/core";
import { applyEnvFileToProcess } from "../config/env-file.js";
import { loadServiceConfig, resolveServicePaths, type ServiceConfig } from "../config/service-config.js";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  dataDir: string;
  configPath: string;
  envFile?: string;
  checks: DoctorCheck[];
}

export interface DoctorInput {
  dataDir?: string;
  configPath?: string;
  envFile?: string;
}

export async function runDoctor(input: DoctorInput = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  let loadedEnvPath: string | undefined;

  if (input.envFile) {
    try {
      const loaded = await applyEnvFileToProcess(input.envFile);
      loadedEnvPath = loaded.path;
      checks.push({
        name: "env-file",
        status: "ok",
        detail: `已加载环境文件 ${loaded.path}（补充 ${loaded.loadedKeys.length} 个未设置的变量）`,
      });
    } catch (error) {
      checks.push({
        name: "env-file",
        status: "error",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const { dataDir, configPath } = resolveServicePaths(
    { dataDir: input.dataDir, configPath: input.configPath },
    process.env,
  );

  // 1. 数据目录与凭据权限检查
  try {
    await access(dataDir, constants.R_OK | constants.W_OK);
    checks.push({ name: "data-dir", status: "ok", detail: `数据目录可读写：${dataDir}` });
  } catch {
    checks.push({
      name: "data-dir",
      status: "warn",
      detail: `数据目录尚未创建或不可写：${dataDir}`,
      hint: `请运行 di init --data-dir ${dataDir}`,
    });
  }

  if (process.platform !== "win32") {
    const authPath = resolve(dataDir, "config/auth.json");
    try {
      const info = await stat(authPath);
      if ((info.mode & 0o077) !== 0) {
        checks.push({
          name: "auth-permissions",
          status: "warn",
          detail: `全局凭据文件权限过宽 (${(info.mode & 0o777).toString(8)})：${authPath}`,
          hint: `建议执行 chmod 600 ${authPath}`,
        });
      }
    } catch {
      // 文件不存在无需告警权限
    }
  }

  // 2. service.json 检查
  let serviceConfig: ServiceConfig | undefined;
  let configExists = false;
  try {
    await access(configPath, constants.R_OK);
    configExists = true;
  } catch {
    configExists = false;
  }

  try {
    serviceConfig = await loadServiceConfig(
      { dataDir: input.dataDir, configPath: input.configPath },
      process.env,
    );
    if (!configExists) {
      checks.push({
        name: "service-config",
        status: "warn",
        detail: `未找到服务配置文件：${configPath}（当前将使用默认空渠道配置）`,
        hint: `如需连接飞书，请运行 di init --data-dir ${dataDir}`,
      });
    } else {
      checks.push({
        name: "service-config",
        status: "ok",
        detail: `服务配置有效：${configPath}（每用户并发排队上限 ${serviceConfig.agent.maxPendingOperationsPerUser}）`,
      });
    }
  } catch (error) {
    checks.push({
      name: "service-config",
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // 3. 全局模型与凭据检查
  const service = new PiService({ dataDir });
  try {
    const modelStatus = await service.admin.getModelStatus();
    if (modelStatus.configError) {
      checks.push({
        name: "global-models",
        status: "error",
        detail: `全局模型或凭据配置异常：${modelStatus.configError}`,
      });
    } else if (modelStatus.availableModelsCount === 0) {
      checks.push({
        name: "global-models",
        status: "error",
        detail: "当前没有可用的全局模型或凭据（0 个可用模型）。",
        hint: "请执行 di admin auth set <provider>（内置供应商）或 di admin provider add <id> <baseUrl> --models <ids>（自定义供应商）。",
      });
    } else if (modelStatus.defaultModel && !modelStatus.defaultModelValid) {
      checks.push({
        name: "global-models",
        status: "error",
        detail: `全局默认模型不存在：${modelStatus.defaultModel}`,
        hint: "请执行 di admin model default <provider>/<modelId> 或 di admin model default --clear。",
      });
    } else if (modelStatus.defaultModel && !modelStatus.defaultModelAuthenticated) {
      checks.push({
        name: "global-models",
        status: "error",
        detail: `全局默认模型 ${modelStatus.defaultModel} 尚未配置可用凭据。`,
        hint: `请执行 di admin auth set ${modelStatus.defaultModel.split("/")[0]} 或配置对应环境变量。`,
      });
    } else {
      const providersText = modelStatus.availableProviders
        .map((item) => `${item.id}(${item.modelCount})`)
        .join("、");
      const defaultText = modelStatus.defaultModel
        ? `默认模型 ${modelStatus.defaultModel}`
        : "未显式固定默认模型（自动选用首个可用模型）";
      checks.push({
        name: "global-models",
        status: "ok",
        detail: `可用模型 ${modelStatus.availableModelsCount} 个（${providersText}）；${defaultText}`,
      });
    }
  } catch (error) {
    checks.push({
      name: "global-models",
      status: "error",
      detail: `检查全局模型失败：${error instanceof Error ? error.message : String(error)}`,
    });
  } finally {
    await service.shutdown();
  }

  // 4. 远程渠道（飞书实例）检查
  if (serviceConfig) {
    const entries = Object.entries(serviceConfig.channels.feishu.instances);
    const enabled = entries.filter(([, instance]) => instance.enabled);
    if (enabled.length === 0) {
      checks.push({
        name: "feishu-channels",
        status: "warn",
        detail: "当前没有启用的飞书应用实例（仅可使用本地 CLI di ask，无法启动 di daemon）。",
        hint: `请在 ${configPath} 中启用实例，或运行 di init --data-dir ${dataDir}`,
      });
    } else {
      for (const [instanceId, instance] of enabled) {
        const missing: string[] = [];
        if (!process.env[instance.appIdEnv]?.trim()) missing.push(instance.appIdEnv);
        if (!process.env[instance.appSecretEnv]?.trim()) missing.push(instance.appSecretEnv);
        if (missing.length > 0) {
          checks.push({
            name: `feishu:${instanceId}`,
            status: "error",
            detail: `飞书实例 ${instanceId} 已启用，但缺少环境变量：${missing.join(", ")}`,
            hint: "请通过环境变量或 --env-file 提供上述凭据（不要写入 service.json）。",
          });
        } else {
          checks.push({
            name: `feishu:${instanceId}`,
            status: "ok",
            detail: `飞书实例 ${instanceId} 凭据与策略就绪（domain=${instance.domain ?? "feishu"}, groupMode=${instance.groupMode}, replyInThread=${instance.replyInThread}）`,
          });
        }
      }
    }
  }

  const ok = !checks.some((check) => check.status === "error");
  return {
    ok,
    dataDir,
    configPath,
    ...(loadedEnvPath ? { envFile: loadedEnvPath } : {}),
    checks,
  };
}

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description("检查部署目录、配置、全局模型凭据和渠道环境变量是否就绪")
    .option("--data-dir <path>", "数据目录")
    .option("--config <path>", "service.json 路径")
    .option("--env-file <path>", "启动前加载的环境变量文件")
    .option("--json", "输出 JSON 格式诊断报告")
    .action(async function (this: Command, options: {
      dataDir?: string;
      config?: string;
      envFile?: string;
      json?: boolean;
    }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const report = await runDoctor({
        dataDir: options.dataDir ?? globals.dataDir,
        configPath: options.config,
        envFile: options.envFile,
      });

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const icon = (status: DoctorCheck["status"]) =>
          status === "ok" ? "✓" : status === "warn" ? "!" : "✗";
        console.log(`DI 部署自检（数据目录：${report.dataDir}）`);
        for (const check of report.checks) {
          console.log(`  [${icon(check.status)}] ${check.name}: ${check.detail}`);
          if (check.hint) console.log(`      → ${check.hint}`);
        }
        console.log("");
        console.log(report.ok ? "检查通过：服务已具备运行条件。" : "检查未通过：请先修复上述 [✗] 项。");
      }

      if (!report.ok) process.exitCode = 1;
    });
}
