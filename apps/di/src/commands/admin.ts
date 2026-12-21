import type { Command } from "commander";
import { LinuxUserProvisioner, PiService, type GlobalModelDefinitionInput } from "@di/core";
import { readSecretFromStdin, readSecretFromTty } from "../channels/cli/secret-prompt.js";
import { applyEffectiveEnvToProcess } from "../config/env-file.js";
import { resolveEffectiveDataDir } from "../config/cli-defaults.js";
import { loadServiceConfig } from "../config/service-config.js";

function positiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("必须是正整数。");
  return parsed;
}

function resolveAdminOptions(command: Command): { dataDir?: string; envFile?: string } {
  const opts = command.optsWithGlobals() as { dataDir?: string; envFile?: string };
  return { dataDir: opts.dataDir, envFile: opts.envFile };
}

async function withService<T>(command: Command, fn: (service: PiService) => Promise<T>): Promise<T> {
  const { dataDir: rawDataDir, envFile } = resolveAdminOptions(command);
  const dataDir = resolveEffectiveDataDir(rawDataDir, process.env);
  await applyEffectiveEnvToProcess({ dataDir, envFile });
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
        const { dataDir: rawDataDir, envFile } = resolveAdminOptions(this);
        const dataDir = resolveEffectiveDataDir(rawDataDir, process.env);
        await applyEffectiveEnvToProcess({ dataDir, envFile });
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
      const { dataDir: rawDataDir, envFile } = resolveAdminOptions(this);
      const dataDir = resolveEffectiveDataDir(rawDataDir, process.env);
      await applyEffectiveEnvToProcess({ dataDir, envFile });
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
      const { dataDir: rawDataDir, envFile } = resolveAdminOptions(this);
      const dataDir = resolveEffectiveDataDir(rawDataDir, process.env);
      await applyEffectiveEnvToProcess({ dataDir, envFile });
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
}
