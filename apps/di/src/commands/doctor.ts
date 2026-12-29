import { access, constants, lstat, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { diagnoseBrowserEnvironment, LinuxUserProvisioner, PiService } from "@di/core";
import { probeFeishuCredentials } from "../channels/feishu/feishu-probe.js";
import { applyEffectiveEnvToProcess } from "../config/env-file.js";
import {
  findDuplicateFeishuAppIds,
  loadServiceConfig,
  resolveFeishuInstanceProfile,
  resolveServicePaths,
  type ServiceConfig,
} from "../config/service-config.js";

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
  probe?: boolean;
  probeFeishu?: typeof probeFeishuCredentials;
  diagnoseBrowser?: typeof diagnoseBrowserEnvironment;
}

export async function runDoctor(input: DoctorInput = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  let loadedEnvPath: string | undefined;

  try {
    const loaded = await applyEffectiveEnvToProcess({ dataDir: input.dataDir, envFile: input.envFile });
    if (loaded.path) {
      loadedEnvPath = loaded.path;
      const label = loaded.explicit ? "已加载环境文件" : "已自动加载默认环境文件";
      checks.push({
        name: "env-file",
        status: "ok",
        detail: `${label} ${loaded.path}（补充 ${loaded.loadedKeys.length} 个未设置的变量）`,
      });
    }
  } catch (error) {
    checks.push({
      name: "env-file",
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const { dataDir, configPath } = resolveServicePaths(
    { dataDir: input.dataDir, configPath: input.configPath },
    process.env,
  );

  // 1. 数据目录与敏感文件权限检查
  try {
    await access(dataDir, constants.R_OK | constants.W_OK);
    checks.push({ name: "data-dir", status: "ok", detail: `数据目录可读写：${dataDir}` });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM") {
      checks.push({
        name: "data-dir",
        status: "error",
        detail: `数据目录无读写权限：${dataDir}`,
        hint: `请使用 sudo di doctor 或检查目录属主与权限：${dataDir}`,
      });
    } else {
      checks.push({
        name: "data-dir",
        status: "warn",
        detail: `数据目录尚未创建或不可写：${dataDir}`,
        hint: `请运行 di init --data-dir ${dataDir}`,
      });
    }
  }

  if (process.platform !== "win32") {
    for (const [checkName, filePath, label] of [
      ["auth-permissions", resolve(dataDir, "config/auth.json"), "全局凭据文件"],
      ["users-permissions", resolve(dataDir, "users.json"), "用户映射文件"],
      ...(loadedEnvPath ? [["env-permissions", loadedEnvPath, "环境文件"]] : []),
    ] as const) {
      try {
        const info = await stat(filePath);
        if ((info.mode & 0o077) !== 0) {
          checks.push({
            name: checkName,
            status: "warn",
            detail: `${label}权限过宽 (${(info.mode & 0o777).toString(8)})：${filePath}`,
            hint: `建议执行 chmod 600 ${filePath}`,
          });
        }
      } catch {
        // 文件不存在无需告警权限
      }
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
        hint: `如需连接飞书，请运行 di init --data-dir ${dataDir} 或 di channel feishu add <名称>`,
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

  // 2.5 隔离模式检查
  if (serviceConfig) {
    if (serviceConfig.isolation.mode === "none") {
      checks.push({
        name: "isolation",
        status: "ok",
        detail: "隔离模式：none（单进程轻量模式；Linux 多用户真隔离可在 service.json 配置 isolation.mode = \"os-user\"）",
      });
    } else {
      const provisioner = new LinuxUserProvisioner({ settings: serviceConfig.isolation });
      const prereq = provisioner.checkPrerequisites();
      const nonRootError = prereq.errors.find((item) => item.includes("root 权限"));
      const hardErrors = prereq.errors.filter((item) => item !== nonRootError);
      if (hardErrors.length > 0) {
        checks.push({
          name: "isolation",
          status: "error",
          detail: `Linux 系统用户隔离模式前提未满足：${hardErrors.join("；")}`,
        });
      } else if (nonRootError) {
        checks.push({
          name: "isolation",
          status: "warn",
          detail: `隔离模式：os-user（前缀 ${serviceConfig.isolation.userPrefix}，家目录 ${serviceConfig.isolation.homeBaseDir}）；当前进程非 root，运行 daemon 时请通过 systemd 系统服务或 sudo 启动`,
          hint: "安装系统服务：sudo di service install",
        });
      } else {
        checks.push({
          name: "isolation",
          status: "ok",
          detail: `隔离模式：os-user 就绪（前缀 ${serviceConfig.isolation.userPrefix}，家目录 ${serviceConfig.isolation.homeBaseDir}，组 ${serviceConfig.isolation.group}）`,
        });
      }
      if (process.platform === "linux") {
        try {
          const cfgInfo = await stat(resolve(dataDir, "config"));
          if ((cfgInfo.mode & 0o077) !== 0) {
            checks.push({
              name: "config-dir-permissions",
              status: "warn",
              detail: `os-user 模式下配置目录权限过宽 (${(cfgInfo.mode & 0o777).toString(8)})：${resolve(dataDir, "config")}`,
              hint: `建议执行 sudo chmod 700 ${resolve(dataDir, "config")}`,
            });
          }
        } catch {
          // ignore
        }
        try {
          const identityService = new PiService({ dataDir });
          try {
            const users = await identityService.identity.listUsers();
            for (const user of users) {
              if (!user.osUser?.managed) continue;
              try {
                const info = await stat(user.osUser.homeDir);
                if ((info.mode & 0o077) !== 0) {
                  checks.push({
                    name: `os-home:${user.osUser.username}`,
                    status: "warn",
                    detail: `受管用户家目录权限过宽 (${(info.mode & 0o777).toString(8)})：${user.osUser.homeDir}`,
                    hint: `建议执行 sudo chmod 700 ${user.osUser.homeDir}`,
                  });
                }
              } catch {
                checks.push({
                  name: `os-home:${user.osUser.username}`,
                  status: "warn",
                  detail: `受管用户家目录不可访问或尚未创建：${user.osUser.homeDir}`,
                });
              }
            }
          } finally {
            await identityService.shutdown();
          }
        } catch {
          // 忽略 users.json 读取异常，交由核心检查
        }
      }
    }
  }

  // 3. 全局模型与凭据检查（并复用 runtime 校验各飞书实例专属 defaultModel）
  const service = new PiService({ dataDir });
  let modelRuntimeForCheck: Awaited<ReturnType<PiService["config"]["createGlobalModelRuntime"]>> | undefined;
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
      modelRuntimeForCheck = await service.config.createGlobalModelRuntime();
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
        hint: `请运行 di channel feishu add <名称> 或在 ${configPath} 中启用实例`,
      });
    } else {
      for (const [instanceId, instance] of enabled) {
        const appId = process.env[instance.appIdEnv]?.trim();
        const appSecret = process.env[instance.appSecretEnv]?.trim();
        const missing: string[] = [];
        if (!appId) missing.push(instance.appIdEnv);
        if (!appSecret) missing.push(instance.appSecretEnv);
        const desc = instance.description ? ` [${instance.description}]` : "";
        if (missing.length > 0) {
          checks.push({
            name: `feishu:${instanceId}`,
            status: "error",
            detail: `飞书实例 ${instanceId}${desc} 已启用，但缺少环境变量：${missing.join(", ")}`,
            hint: `请运行 di channel feishu auth ${instanceId} 或通过环境变量提供上述凭据。`,
          });
          continue;
        }

        const notes: string[] = [
          `domain=${instance.domain ?? "feishu"}`,
          `groupMode=${instance.groupMode}`,
          `replyInThread=${instance.replyInThread}`,
        ];
        if (instance.defaultModel) notes.push(`defaultModel=${instance.defaultModel}`);
        if (instance.systemPrompt) notes.push("systemPrompt=已配置");

        let status: DoctorCheck["status"] = "ok";
        let hint: string | undefined;

        if (instance.defaultModel && modelRuntimeForCheck) {
          const slash = instance.defaultModel.indexOf("/");
          const provider = instance.defaultModel.slice(0, slash);
          const modelId = instance.defaultModel.slice(slash + 1);
          if (!modelRuntimeForCheck.getModel(provider, modelId)) {
            status = "warn";
            notes.push("专属模型未在全局目录中");
            hint = `请确认模型 ${instance.defaultModel} 已在全局或用户目录中配置。`;
          }
        }

        const profile = resolveFeishuInstanceProfile(dataDir, instance);
        if (profile?.templateDir) {
          try {
            const info = await lstat(profile.templateDir);
            if (info.isSymbolicLink()) {
              status = "warn";
              notes.push(`模板路径是符号链接（将被忽略）: ${profile.templateDir}`);
            } else if (!info.isDirectory()) {
              status = "warn";
              notes.push(`模板路径不是目录: ${profile.templateDir}`);
            }
          } catch {
            status = "warn";
            notes.push(`模板目录不存在: ${profile.templateDir}`);
          }
        }

        if (input.probe && appId && appSecret) {
          const probeFn = input.probeFeishu ?? probeFeishuCredentials;
          const probe = await probeFn({ appId, appSecret, domain: instance.domain });
          if (!probe.ok) {
            checks.push({
              name: `feishu:${instanceId}`,
              status: "error",
              detail: `飞书实例 ${instanceId}${desc} 实测失败：${probe.error}`,
              hint: `请核对 App ID/App Secret 或区域设置后重新运行 di channel feishu auth ${instanceId}`,
            });
            continue;
          }
          if (probe.botName) notes.push(`bot=${probe.botName}`);
          if (probe.warning) {
            status = "warn";
            hint = probe.warning;
          }
        }

        checks.push({
          name: `feishu:${instanceId}`,
          status,
          detail: `飞书实例 ${instanceId}${desc} 凭据与策略就绪（${notes.join(", ")}）`,
          ...(hint ? { hint } : {}),
        });
      }

      const duplicates = findDuplicateFeishuAppIds(serviceConfig.channels.feishu.instances, process.env);
      for (const dup of duplicates) {
        checks.push({
          name: "feishu-duplicate-app-id",
          status: "error",
          detail: `飞书 App ID (${dup.appId}) 同时绑定到多个已启用实例：${dup.instanceIds.join("、")}（同一飞书应用多条长连接会互相抢占消息事件）`,
          hint: `请移除或停用多余实例，例如 di channel feishu remove ${dup.instanceIds[0]} --purge-env`,
        });
      }
    }

    // 5. 内置可选浏览器能力检查（仅当全局或任一已启用实例开启浏览器时执行，保持零默认税）
    const browserInstances = Object.entries(serviceConfig.channels.feishu.instances)
      .filter(([, inst]) => inst.enabled && inst.browserEnabled === true)
      .map(([id]) => id);
    if (serviceConfig.browser.enabled || browserInstances.length > 0) {
      if (serviceConfig.browser.mode === "remote" && serviceConfig.browser.cdpAuthEnv && !serviceConfig.browser.cdpAuthToken) {
        checks.push({
          name: "browser-auth",
          status: "warn",
          detail: `已配置远程 CDP 鉴权变量 ${serviceConfig.browser.cdpAuthEnv}，但当前环境未设置该变量。`,
          hint: `请在 ${resolve(dataDir, "config/daemon.env")} 中设置 ${serviceConfig.browser.cdpAuthEnv}。`,
        });
      }
      const diagnoseFn = input.diagnoseBrowser ?? diagnoseBrowserEnvironment;
      const diag = await diagnoseFn(serviceConfig.browser, { probe: Boolean(input.probe) });
      const scopeDesc = serviceConfig.browser.enabled
        ? "全局启用"
        : `按实例启用(${browserInstances.join(",")})`;
      if (!diag.available) {
        checks.push({
          name: "browser",
          status: "error",
          detail: `浏览器能力未就绪（${scopeDesc} · ${diag.mode}）：${diag.error ?? "未知错误"}`,
          hint: diag.mode === "local"
            ? "Linux 可执行 sudo apt install -y chromium fonts-noto-cjk；或在 service.json 配置 browser.executablePath / browser.mode = \"remote\"。"
            : "请检查 service.json 中 browser.cdpUrl 与远端浏览器服务连通性。",
        });
      } else {
        const infoParts = [
          scopeDesc,
          `mode=${diag.mode}`,
          ...(diag.executablePath ? [diag.executablePath] : []),
          ...(diag.cdpUrl ? [diag.cdpUrl] : []),
          ...(diag.version ? [diag.version] : []),
          `idle=${Math.round(serviceConfig.browser.idleTimeoutMs / 1000)}s`,
        ];
        if (diag.warnings.length > 0) {
          checks.push({
            name: "browser",
            status: "warn",
            detail: `浏览器能力可用但存在提示（${infoParts.join(" · ")}）：${diag.warnings.join("；")}`,
            hint: "Linux 安装中文字体：sudo apt install -y fonts-noto-cjk（或 dnf install -y google-noto-sans-cjk-fonts）",
          });
        } else {
          checks.push({
            name: "browser",
            status: "ok",
            detail: `浏览器能力就绪（${infoParts.join(" · ")}）`,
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
    .option("--env-file <path>", "启动前加载的环境变量文件（省略时自动加载 {dataDir}/config/daemon.env）")
    .option("--probe", "联网向飞书开放平台实测各已启用实例的凭据有效性")
    .option("--json", "输出 JSON 格式诊断报告")
    .action(async function (this: Command, options: {
      dataDir?: string;
      config?: string;
      envFile?: string;
      probe?: boolean;
      json?: boolean;
    }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const report = await runDoctor({
        dataDir: options.dataDir ?? globals.dataDir,
        configPath: options.config,
        envFile: options.envFile,
        probe: Boolean(options.probe),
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
