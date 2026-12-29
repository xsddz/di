import type { Command } from "commander";
import { diagnoseBrowserEnvironment, LinuxUserProvisioner, PiService, type GlobalModelDefinitionInput } from "@di/core";
import { readSecretFromStdin, readSecretFromTty } from "../channels/cli/secret-prompt.js";
import { applyEffectiveEnvToProcess } from "../config/env-file.js";
import { resolveEffectiveDataDir } from "../config/cli-defaults.js";
import { loadServiceConfig, mutateBrowserConfig, type BrowserFileConfig } from "../config/service-config.js";

function positiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("必须是正整数。");
  return parsed;
}

function resolveAdminOptions(command: Command): { dataDir?: string; envFile?: string } {
  const opts = command.optsWithGlobals() as { dataDir?: string; envFile?: string };
  return { dataDir: opts.dataDir, envFile: opts.envFile };
}

async function resolveAdminEnvAndDataDir(command: Command): Promise<string> {
  const { dataDir: rawDataDir, envFile } = resolveAdminOptions(command);
  if (envFile) {
    await applyEffectiveEnvToProcess({ dataDir: rawDataDir, envFile });
  }
  const dataDir = resolveEffectiveDataDir(rawDataDir, process.env);
  if (!envFile) {
    await applyEffectiveEnvToProcess({ dataDir });
  }
  return dataDir;
}

async function withService<T>(command: Command, fn: (service: PiService) => Promise<T>): Promise<T> {
  const dataDir = await resolveAdminEnvAndDataDir(command);
  const service = new PiService({ dataDir });
  try {
    return await fn(service);
  } finally {
    await service.shutdown();
  }
}

async function executeAdmin(command: Command, parts: readonly string[]): Promise<void> {
  await withService(command, async (service) => {
    console.log(await service.admin.executeTokens(parts, { throwOnUsage: true }));
  });
}

function buildModelInput(
  id: string,
  options: {
    name?: string;
    reasoning?: boolean;
    vision?: boolean;
    contextWindow?: number;
    maxTokens?: number;
  },
): GlobalModelDefinitionInput {
  return {
    id,
    ...(options.name ? { name: options.name } : {}),
    ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
    ...(options.vision ? { input: ["text", "image"] as Array<"text" | "image"> } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
  };
}

export function registerAdminCommand(program: Command): void {
  const admin = program
    .command("admin")
    .description("管理全局模型、供应商、凭据、用户与管理员权限")
    .option("--data-dir <path>", "数据目录")
    .option("--env-file <path>", "环境变量文件路径（省略时自动加载 {dataDir}/config/daemon.env）");
  admin.action(() => admin.outputHelp());

  const model = admin.command("model").description("管理全局模型目录");
  model.action(() => model.outputHelp());
  model.command("list")
    .description("列出全局 Provider 及模型")
    .action(async function (this: Command) {
      await executeAdmin(this, ["model", "list"]);
    });
  model.command("default")
    .description("查看、设置或清除全局默认模型")
    .argument("[model]", "默认模型标识，格式为 <provider>/<modelId>")
    .option("--clear", "清除全局默认模型")
    .action(async function (this: Command, target: string | undefined, options: { clear?: boolean }) {
      if (options.clear && target) throw new Error("不能同时指定模型与 --clear。");
      if (options.clear) {
        await executeAdmin(this, ["model", "default", "--clear"]);
        return;
      }
      await executeAdmin(this, target ? ["model", "default", target] : ["model", "default"]);
    });

  const provider = admin.command("provider").description("管理全局供应商与自定义模型");
  provider.action(() => provider.outputHelp());
  provider.command("list")
    .description("列出全局已配置和已认证供应商")
    .option("--all", "显示全部内置与自定义供应商")
    .action(async function (this: Command, options: { all?: boolean }) {
      await executeAdmin(this, options.all ? ["provider", "list", "--all"] : ["provider", "list"]);
    });
  provider.command("add")
    .description("添加或更新全局自定义供应商（支持中转或本地兼容接口）")
    .argument("<id>", "供应商 ID（如 my-proxy、ollama）")
    .argument("<baseUrl>", "接口 Base URL（http:// 或 https://）")
    .option("--protocol <protocol>", "接口协议（openai-completions|openai-responses|anthropic-messages|google-generative-ai）", "openai-completions")
    .option("--models <ids>", "逗号分隔的模型 ID 列表")
    .option("--discover", "从接口 /models 自动发现模型并合并")
    .option("--allow-private", "配合 --discover 允许访问本机或内网地址")
    .option("--name <displayName>", "供应商展示名称")
    .option("--auth-header", "显式附加 Authorization: Bearer 请求头")
    .option("--reasoning", "标记 --models 中指定的模型支持推理思考")
    .option("--vision", "标记 --models 中指定的模型支持图片输入")
    .option("--context-window <tokens>", "上下文窗口大小（tokens）", positiveInt)
    .option("--max-tokens <tokens>", "最大输出长度（tokens）", positiveInt)
    .action(async function (this: Command, id: string, baseUrl: string, options: {
      protocol: string;
      models?: string;
      discover?: boolean;
      allowPrivate?: boolean;
      name?: string;
      authHeader?: boolean;
      reasoning?: boolean;
      vision?: boolean;
      contextWindow?: number;
      maxTokens?: number;
    }) {
      await withService(this, async (service) => {
        const manualIds = (options.models ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        const discovered = options.discover
          ? await service.admin.discoverProviderModels({
              baseUrl,
              protocol: options.protocol,
              providerId: id,
              allowPrivate: Boolean(options.allowPrivate),
            })
          : [];
        const modelMap = new Map<string, GlobalModelDefinitionInput>();
        for (const item of discovered) {
          modelMap.set(item.id, buildModelInput(item.id, {
            name: item.name,
            reasoning: options.reasoning,
            vision: options.vision,
            contextWindow: options.contextWindow,
            maxTokens: options.maxTokens,
          }));
        }
        for (const modelId of manualIds) {
          const existing = modelMap.get(modelId);
          modelMap.set(modelId, {
            ...existing,
            ...buildModelInput(modelId, {
              name: existing?.name,
              reasoning: options.reasoning,
              vision: options.vision,
              contextWindow: options.contextWindow,
              maxTokens: options.maxTokens,
            }),
          });
        }
        const models = [...modelMap.values()];
        if (models.length === 0) {
          throw new Error("未提供任何模型。请通过 --models <id1,id2> 指定模型，或使用 --discover 自动发现。");
        }
        const saved = await service.admin.setCustomProvider({
          id,
          name: options.name,
          baseUrl,
          protocol: options.protocol,
          authHeader: options.authHeader ? true : undefined,
          models,
        });
        console.log(`已保存全局供应商：${saved.id}`);
        console.log(`协议：${saved.protocol}`);
        console.log(`Base URL：${saved.baseUrl}`);
        console.log(`模型（${saved.models.length} 个）：${saved.models.join(", ")}`);
        if (!saved.authConfigured) {
          console.log(`下一步：执行 di admin auth set ${saved.id} 配置全局 API Key`);
        }
      });
    });
  provider.command("override")
    .description("覆盖内置供应商的 Base URL（保留 pi 内置模型目录）")
    .argument("<providerId>", "内置供应商 ID（如 openai、anthropic、google）")
    .argument("<baseUrl>", "代理或自定义 Base URL")
    .action(async function (this: Command, providerId: string, baseUrl: string) {
      await executeAdmin(this, ["provider", "override", providerId, baseUrl]);
    });
  provider.command("remove")
    .description("删除全局自定义供应商或内置覆盖")
    .argument("<providerId>", "供应商 ID")
    .action(async function (this: Command, providerId: string) {
      await executeAdmin(this, ["provider", "remove", providerId]);
    });
  provider.command("add-model")
    .description("向全局自定义供应商添加或更新单个模型")
    .argument("<providerId>", "自定义供应商 ID")
    .argument("<modelId>", "模型 ID")
    .option("--name <displayName>", "模型展示名称")
    .option("--reasoning", "标记模型支持推理思考")
    .option("--vision", "标记模型支持图片输入")
    .option("--context-window <tokens>", "上下文窗口大小（tokens）", positiveInt)
    .option("--max-tokens <tokens>", "最大输出长度（tokens）", positiveInt)
    .action(async function (this: Command, providerId: string, modelId: string, options: {
      name?: string;
      reasoning?: boolean;
      vision?: boolean;
      contextWindow?: number;
      maxTokens?: number;
    }) {
      await withService(this, async (service) => {
        const saved = await service.admin.addProviderModel(providerId, buildModelInput(modelId, options));
        console.log(`已为全局供应商 ${saved.id} 保存模型 ${modelId}（当前共 ${saved.models.length} 个模型）。`);
      });
    });
  provider.command("remove-model")
    .description("从全局自定义供应商移除模型")
    .argument("<providerId>", "自定义供应商 ID")
    .argument("<modelId>", "模型 ID")
    .action(async function (this: Command, providerId: string, modelId: string) {
      await executeAdmin(this, ["provider", "remove-model", providerId, modelId]);
    });

  const auth = admin.command("auth").description("管理全局共享凭据");
  auth.action(() => auth.outputHelp());
  auth.command("list")
    .description("列出全局 auth.json 中已保存凭据的供应商")
    .action(async function (this: Command) {
      await executeAdmin(this, ["auth", "list"]);
    });
  auth.command("set")
    .description("安全保存全局供应商 API Key（不接收命令行明文参数）")
    .argument("<providerId>", "供应商 ID（如 openai、anthropic、my-proxy）")
    .option("--stdin", "从标准输入读取 API Key")
    .option("--from-env <envName>", "从指定环境变量读取 API Key")
    .action(async function (this: Command, providerId: string, options: { stdin?: boolean; fromEnv?: string }) {
      if (options.stdin && options.fromEnv) {
        throw new Error("不能同时指定 --stdin 与 --from-env。");
      }
      let apiKey: string;
      if (options.fromEnv) {
        await resolveAdminEnvAndDataDir(this);
        const envName = options.fromEnv.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
          throw new Error(`环境变量名称无效: ${envName}`);
        }
        const value = process.env[envName]?.trim();
        if (!value) throw new Error(`环境变量 ${envName} 未设置或为空。`);
        apiKey = value;
      } else if (options.stdin) {
        apiKey = await readSecretFromStdin();
      } else {
        apiKey = await readSecretFromTty(`请输入全局供应商 ${providerId} 的 API Key（输入不回显，写入 0600 权限 auth.json）：`);
      }

      await withService(this, async (service) => {
        const result = await service.admin.setApiKey(providerId, apiKey);
        if (!result.recognized) {
          console.log(`已保存全局 API Key：${result.providerId}`);
          console.log(`提示：当前尚未识别到供应商 ${result.providerId}，如为自定义接口请再执行 di admin provider add ${result.providerId} <baseUrl> --models <ids>。`);
          return;
        }
        console.log(`已保存全局 API Key：${result.providerId}（当前可用模型：${result.availableModelsCount} 个）。`);
      });
    });
  auth.command("remove")
    .description("删除全局 auth.json 中的供应商凭据")
    .argument("<providerId>", "供应商 ID")
    .action(async function (this: Command, providerId: string) {
      await executeAdmin(this, ["auth", "remove", providerId]);
    });

  const user = admin.command("user").description("管理内部用户");
  user.action(() => user.outputHelp());
  user.command("list")
    .description("列出内部用户、权限和状态")
    .action(async function (this: Command) {
      await executeAdmin(this, ["user", "list"]);
    });
  user.command("merge")
    .description("转移身份绑定，不合并用户数据")
    .argument("<from>", "来源用户 ID")
    .argument("<to>", "目标用户 ID")
    .action(async function (this: Command, from: string, to: string) {
      await executeAdmin(this, ["user", "merge", from, to]);
    });
  user.command("rename")
    .description("修改用户的渠道账号名称（保留 userId、家目录与会话）")
    .argument("<userId>", "用户 ID")
    .argument("<newName>", "新的账号名称")
    .option("--instance <platform:instance>", "仅修改指定渠道实例（例如 feishu:default）")
    .action(async function (this: Command, userId: string, newName: string, options: { instance?: string }) {
      const args = options.instance
        ? ["user", "rename", userId, newName, options.instance]
        : ["user", "rename", userId, newName];
      await executeAdmin(this, args);
    });
  user.command("unbind")
    .description("解绑用户的渠道身份以便其重新 /init（保留原家目录数据）")
    .argument("<userId>", "用户 ID")
    .option("--instance <platform:instance>", "仅解绑指定渠道实例（例如 feishu:default）")
    .action(async function (this: Command, userId: string, options: { instance?: string }) {
      const args = options.instance
        ? ["user", "unbind", userId, options.instance]
        : ["user", "unbind", userId];
      await executeAdmin(this, args);
    });
  user.command("enable")
    .description("启用用户")
    .argument("<userId>", "用户 ID")
    .action(async function (this: Command, userId: string) {
      await executeAdmin(this, ["user", "enable", userId]);
    });
  user.command("disable")
    .description("禁用用户并终止其活动 runtime")
    .argument("<userId>", "用户 ID")
    .action(async function (this: Command, userId: string) {
      await executeAdmin(this, ["user", "disable", userId]);
    });
  user.command("bind-os")
    .description("将 DI 用户显式绑定到宿主机已有的 Linux 系统用户（os-user 隔离模式）")
    .argument("<userId>", "内部用户 ID")
    .argument("<linuxUser>", "宿主机已存在的普通 Linux 用户名")
    .option("--allow-system-uid", "允许绑定 UID < 1000 的非 root 系统账号")
    .action(async function (this: Command, userId: string, linuxUser: string, options: { allowSystemUid?: boolean }) {
      const dataDir = await resolveAdminEnvAndDataDir(this);
      const serviceConfig = await loadServiceConfig({ dataDir }, process.env);
      const provisioner = new LinuxUserProvisioner({ settings: serviceConfig.isolation });
      await withService(this, async (service) => {
        const binding = await provisioner.bindExistingUser(userId, linuxUser, service.identity, {
          allowSystemUid: options.allowSystemUid,
        });
        console.log(`已将用户 ${userId} 绑定至 Linux 系统用户 ${binding.username}（uid=${binding.uid}, gid=${binding.gid}, home=${binding.homeDir}）。`);
      });
    });
  user.command("add-os")
    .description("为宿主机已有普通 Linux 用户新建 DI 账号并授权使用 di ask（os-user 隔离模式）")
    .argument("<linuxUser>", "宿主机已存在的普通 Linux 用户名")
    .option("--name <displayName>", "显示名称（默认使用 Linux 用户名）")
    .option("--allow-system-uid", "允许绑定 UID < 1000 的非 root 系统账号")
    .action(async function (this: Command, linuxUser: string, options: { name?: string; allowSystemUid?: boolean }) {
      const dataDir = await resolveAdminEnvAndDataDir(this);
      const serviceConfig = await loadServiceConfig({ dataDir }, process.env);
      const provisioner = new LinuxUserProvisioner({ settings: serviceConfig.isolation });
      await withService(this, async (service) => {
        const created = await provisioner.createUserForExistingOsUser(linuxUser, service.identity, {
          allowSystemUid: options.allowSystemUid,
          displayName: options.name,
        });
        console.log(`已创建 DI 用户 ${created.user.userId} 并绑定至 Linux 用户 ${created.osUser.username}（uid=${created.osUser.uid}, home=${created.osUser.homeDir}）。`);
      });
    });

  admin.command("grant")
    .description("授予用户管理员权限")
    .argument("<userId>", "用户 ID")
    .action(async function (this: Command, userId: string) {
      await executeAdmin(this, ["grant", userId]);
    });
  admin.command("revoke")
    .description("撤销用户管理员权限")
    .argument("<userId>", "用户 ID")
    .action(async function (this: Command, userId: string) {
      await executeAdmin(this, ["revoke", userId]);
    });

  const browser = admin.command("browser").description("管理内置可选浏览器能力（本机无头 Chromium 或远程 CDP）");
  browser.action(() => browser.outputHelp());
  browser.command("status")
    .description("查看当前浏览器配置并探测可用性")
    .option("--probe", "实测无头浏览器启动或远端 CDP 连通性")
    .option("--json", "输出 JSON 格式")
    .action(async function (this: Command, options: { probe?: boolean; json?: boolean }) {
      const dataDir = await resolveAdminEnvAndDataDir(this);
      const serviceConfig = await loadServiceConfig({ dataDir }, process.env);
      const diag = await diagnoseBrowserEnvironment(serviceConfig.browser, { probe: Boolean(options.probe) });
      const instanceOverrides = Object.entries(serviceConfig.channels.feishu.instances)
        .filter(([, inst]) => inst.browserEnabled !== undefined)
        .map(([name, inst]) => ({ instance: name, enabled: Boolean(inst.browserEnabled) }));
      if (options.json) {
        console.log(JSON.stringify({
          config: {
            enabled: serviceConfig.browser.enabled,
            mode: serviceConfig.browser.mode,
            executablePath: serviceConfig.browser.executablePath,
            cdpUrl: serviceConfig.browser.cdpUrl,
            cdpAuthEnv: serviceConfig.browser.cdpAuthEnv,
            idleTimeoutMs: serviceConfig.browser.idleTimeoutMs,
            navigationTimeoutMs: serviceConfig.browser.navigationTimeoutMs,
            allowPrivateNetwork: serviceConfig.browser.allowPrivateNetwork,
            persistProfile: serviceConfig.browser.persistProfile,
            viewport: serviceConfig.browser.viewport,
            maxPagesPerUser: serviceConfig.browser.maxPagesPerUser,
          },
          instanceOverrides,
          diagnostic: diag,
        }, null, 2));
        return;
      }
      console.log(`全局浏览器能力：${serviceConfig.browser.enabled ? "已启用" : "未启用"}（mode=${serviceConfig.browser.mode}）`);
      console.log(`  空闲自动回收：${Math.round(serviceConfig.browser.idleTimeoutMs / 1000)}s · 视口：${serviceConfig.browser.viewport.width}x${serviceConfig.browser.viewport.height}`);
      console.log(`  私网访问：${serviceConfig.browser.allowPrivateNetwork ? "允许" : "禁止（工作区本地 HTML 预览始终可用）"} · 持久化 Profile：${serviceConfig.browser.persistProfile ? "是" : "否"}`);
      if (serviceConfig.browser.mode === "remote") {
        console.log(`  远端 CDP：${serviceConfig.browser.cdpUrl ?? "（未配置）"}${serviceConfig.browser.cdpAuthEnv ? ` · 鉴权变量：${serviceConfig.browser.cdpAuthEnv}` : ""}`);
      } else {
        console.log(`  浏览器路径：${diag.executablePath ?? "（未检测到）"}${diag.version ? ` · ${diag.version}` : ""}`);
      }
      if (instanceOverrides.length > 0) {
        console.log(`  飞书实例覆盖：${instanceOverrides.map((o) => `${o.instance}=${o.enabled ? "启用" : "禁用"}`).join("、")}`);
      }
      if (!diag.available) {
        console.log(`  状态：[✗] ${diag.error ?? "不可用"}`);
        process.exitCode = 1;
      } else if (diag.warnings.length > 0) {
        console.log(`  状态：[!] 可用，但存在提示：${diag.warnings.join("；")}`);
      } else {
        console.log("  状态：[✓] 就绪");
      }
    });
  browser.command("enable")
    .description("全局启用内置浏览器能力并写入 service.json")
    .option("--mode <mode>", "运行模式（local|remote）")
    .option("--executable <path>", "local 模式显式指定 Chromium/Chrome 绝对路径")
    .option("--cdp-url <url>", "remote 模式指定远端 CDP 地址（ws://、wss://、http:// 或 https://）")
    .option("--cdp-auth-env <envName>", "remote 模式鉴权令牌对应的环境变量名（存入 daemon.env）")
    .option("--idle-seconds <seconds>", "无操作自动关闭浏览器的秒数（10–3600，默认 180）", positiveInt)
    .option("--allow-private", "允许浏览器访问私网/本机回环地址（默认禁止）")
    .option("--no-allow-private", "禁止浏览器访问私网/本机回环地址")
    .option("--no-persist-profile", "关闭用户持久化浏览器 Profile（每次使用临时目录）")
    .option("--probe", "保存前先探测浏览器是否可用")
    .action(async function (this: Command, options: {
      mode?: "local" | "remote";
      executable?: string;
      cdpUrl?: string;
      cdpAuthEnv?: string;
      idleSeconds?: number;
      allowPrivate?: boolean;
      persistProfile?: boolean;
      probe?: boolean;
    }) {
      const dataDir = await resolveAdminEnvAndDataDir(this);
      const patch: BrowserFileConfig = { enabled: true };
      if (options.mode) patch.mode = options.mode;
      if (options.executable !== undefined) patch.executablePath = options.executable.trim();
      if (options.cdpUrl !== undefined) {
        patch.cdpUrl = options.cdpUrl.trim();
        if (!patch.mode) patch.mode = "remote";
      }
      if (options.cdpAuthEnv !== undefined) patch.cdpAuthEnv = options.cdpAuthEnv.trim();
      if (options.idleSeconds !== undefined) patch.idleTimeoutMs = options.idleSeconds * 1_000;
      if (this.getOptionValueSource("allowPrivate") === "cli") {
        patch.allowPrivateNetwork = Boolean(options.allowPrivate);
      }
      if (this.getOptionValueSource("persistProfile") === "cli") {
        patch.persistProfile = Boolean(options.persistProfile);
      }
      const { configPath, browser: updated } = await mutateBrowserConfig({ dataDir }, patch, process.env);
      console.log(`已全局启用内置浏览器能力（${configPath}，mode=${updated.mode}）。`);
      if (options.probe) {
        const diag = await diagnoseBrowserEnvironment(updated, { probe: true });
        if (!diag.available) {
          console.log(`  [✗] 探测失败：${diag.error}`);
          process.exitCode = 1;
        } else {
          console.log(`  [✓] 探测通过：${diag.executablePath ?? diag.cdpUrl}${diag.version ? ` (${diag.version})` : ""}`);
          for (const warn of diag.warnings) console.log(`  [!] ${warn}`);
        }
      }
      console.log("提示：若 di daemon 已在运行，请执行 di service restart 使全局浏览器配置生效。");
    });
  browser.command("disable")
    .description("全局关闭内置浏览器能力（仍可通过 di channel feishu update --browser 按实例开启）")
    .action(async function (this: Command) {
      const dataDir = await resolveAdminEnvAndDataDir(this);
      const { configPath } = await mutateBrowserConfig({ dataDir }, { enabled: false }, process.env);
      console.log(`已全局关闭内置浏览器能力（${configPath}）。`);
      console.log("提示：若 di daemon 已在运行，请执行 di service restart 使全局配置生效。");
    });
}
