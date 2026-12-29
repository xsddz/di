import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { PiService } from "@di/core";
import { readSecretFromStdin, readSecretFromTty } from "../channels/cli/secret-prompt.js";
import { probeFeishuCredentials, type FeishuProbeResult } from "../channels/feishu/feishu-probe.js";
import {
  defaultEnvFilePath,
  loadEffectiveEnv,
  removeEnvFileKeys,
  upsertEnvFile,
} from "../config/env-file.js";
import {
  ALLOWED_DEFAULT_TOOLS,
  defaultFeishuEnvNames,
  ENV_VAR_NAME_PATTERN,
  findDuplicateFeishuAppIds,
  findFeishuInstancesByAppId,
  loadServiceConfig,
  mutateFeishuInstanceConfig,
  resolveServicePaths,
  validateFeishuInstanceName,
  type FeishuFileConfig,
  type FeishuInstanceConfig,
} from "../config/service-config.js";
import {
  formatMaterializedTemplateLines,
  isTemplatePresetName,
  materializeTemplatePreset,
  PERSONAL_ASSISTANT_PRESET,
  SUPPORTED_TEMPLATE_PRESETS,
} from "../templates/personal-assistant.js";

function globalPaths(command: Command, options: { dataDir?: string; config?: string }) {
  const globals = command.optsWithGlobals() as { dataDir?: string; config?: string };
  return {
    dataDir: options.dataDir ?? globals.dataDir,
    configPath: options.config ?? globals.config,
  };
}

function parseToolsOption(raw: string): string[] {
  const tools = raw.split(",").map((item) => item.trim()).filter(Boolean);
  if (tools.length === 0) throw new Error("--default-tools 不能为空。");
  const allowed = new Set<string>(ALLOWED_DEFAULT_TOOLS);
  for (const tool of tools) {
    if (!allowed.has(tool)) {
      throw new Error(`不支持的工具名: ${tool}（支持: ${ALLOWED_DEFAULT_TOOLS.join(", ")}）`);
    }
  }
  return [...new Set(tools)];
}

async function resolvePromptText(promptText?: string, promptFile?: string): Promise<string | undefined> {
  if (promptText && promptFile) throw new Error("不能同时指定 --system-prompt 与 --system-prompt-file。");
  if (promptFile) {
    const content = (await readFile(resolve(promptFile), "utf-8")).trim();
    if (!content) throw new Error(`提示词文件为空: ${promptFile}`);
    return content;
  }
  return promptText?.trim() || undefined;
}

function readEnvValueOrThrow(envName: string, label: string): string {
  const trimmed = envName.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) throw new Error(`${label}环境变量名无效: ${trimmed}`);
  const value = process.env[trimmed]?.trim();
  if (!value) throw new Error(`环境变量 ${trimmed} 未设置或为空。`);
  return value;
}

interface FeishuListEntry {
  name: string;
  enabled: boolean;
  domain: "feishu" | "lark";
  groupMode: "disabled" | "mention" | "open";
  replyInThread: boolean;
  appIdEnv: string;
  appSecretEnv: string;
  credentialsReady: boolean;
  missingEnv: string[];
  description?: string;
  defaultModel?: string;
  hasSystemPrompt: boolean;
  defaultTools?: string[];
  templateDir?: string;
  browserEnabled?: boolean;
  duplicateAppIdWith?: string[];
}

function summarizeFeishuInstances(
  instances: Record<string, FeishuInstanceConfig>,
  env: NodeJS.ProcessEnv,
): FeishuListEntry[] {
  const duplicates = findDuplicateFeishuAppIds(instances, env);
  const conflictMap = new Map<string, string[]>();
  for (const dup of duplicates) {
    for (const id of dup.instanceIds) {
      conflictMap.set(id, dup.instanceIds.filter((other) => other !== id));
    }
  }
  return Object.entries(instances)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, instance]) => {
      const missingEnv: string[] = [];
      if (!env[instance.appIdEnv]?.trim()) missingEnv.push(instance.appIdEnv);
      if (!env[instance.appSecretEnv]?.trim()) missingEnv.push(instance.appSecretEnv);
      const duplicateAppIdWith = conflictMap.get(name);
      return {
        name,
        enabled: instance.enabled,
        domain: instance.domain ?? "feishu",
        groupMode: instance.groupMode,
        replyInThread: instance.replyInThread,
        appIdEnv: instance.appIdEnv,
        appSecretEnv: instance.appSecretEnv,
        credentialsReady: missingEnv.length === 0,
        missingEnv,
        ...(instance.description ? { description: instance.description } : {}),
        ...(instance.defaultModel ? { defaultModel: instance.defaultModel } : {}),
        hasSystemPrompt: Boolean(instance.systemPrompt),
        ...(instance.defaultTools ? { defaultTools: instance.defaultTools } : {}),
        ...(instance.templateDir ? { templateDir: instance.templateDir } : {}),
        ...(instance.browserEnabled !== undefined ? { browserEnabled: instance.browserEnabled } : {}),
        ...(duplicateAppIdWith?.length ? { duplicateAppIdWith } : {}),
      };
    });
}

function printFeishuList(entries: FeishuListEntry[], envFileUsed?: string): void {
  if (entries.length === 0) {
    console.log("尚未配置任何飞书机器人实例。");
    console.log("提示：执行 di channel feishu add <实例名> 添加第一个机器人。");
    return;
  }
  console.log(`飞书机器人实例（共 ${entries.length} 个${envFileUsed ? `，已加载 ${envFileUsed}` : ""}）：`);
  for (const item of entries) {
    const state = item.enabled ? "已启用" : "已停用";
    const cred = item.credentialsReady ? "凭据就绪" : `缺少 ${item.missingEnv.join(", ")}`;
    const desc = item.description ? ` — ${item.description}` : "";
    console.log(`  ${item.name} [${state} · ${cred}]${desc}`);
    console.log(`    区域: ${item.domain} · 群聊: ${item.groupMode} · 话题回复: ${item.replyInThread ? "是" : "否"}`);
    console.log(`    凭据变量: ${item.appIdEnv}, ${item.appSecretEnv}`);
    if (item.duplicateAppIdWith?.length) {
      console.log(`    警告: 与 ${item.duplicateAppIdWith.join("、")} 共用同一 App ID，请停用或移除多余实例！`);
    }
    const extras: string[] = [];
    if (item.defaultModel) extras.push(`默认模型: ${item.defaultModel}`);
    if (item.hasSystemPrompt) extras.push("角色提示词: 已配置");
    if (item.defaultTools) extras.push(`默认工具: ${item.defaultTools.join(",")}`);
    if (item.templateDir) extras.push(`模板目录: ${item.templateDir}`);
    if (item.browserEnabled !== undefined) extras.push(`浏览器: ${item.browserEnabled ? "启用" : "禁用"}`);
    if (extras.length > 0) console.log(`    角色设定: ${extras.join(" · ")}`);
  }
}

async function askLine(rl: ReturnType<typeof createInterface>, prompt: string, defaultValue?: string): Promise<string> {
  const suffix = defaultValue !== undefined && defaultValue !== "" ? ` [${defaultValue}]` : "";
  const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
  return answer || defaultValue || "";
}

async function warnIfModelUnknown(dataDir: string, modelRef?: string): Promise<void> {
  if (!modelRef) return;
  const service = new PiService({ dataDir });
  try {
    const status = await service.admin.getModelStatus();
    if (status.configError) return;
    const runtime = await service.config.createGlobalModelRuntime();
    const slash = modelRef.indexOf("/");
    const provider = modelRef.slice(0, slash);
    const modelId = modelRef.slice(slash + 1);
    if (!runtime.getModel(provider, modelId)) {
      console.log(`提示：当前全局/内置目录中尚未找到模型 ${modelRef}，请确认后续通过 di admin provider add 或个人 /provider 添加。`);
    }
  } catch {
    // 校验提示不阻塞实例保存
  } finally {
    await service.shutdown();
  }
}

async function collectCredentials(options: {
  instanceName: string;
  appId?: string;
  appIdFromEnv?: string;
  secretStdin?: boolean;
  secretFromEnv?: string;
  allowSkipInTty?: boolean;
}): Promise<{ appId: string; appSecret: string } | undefined> {
  if (options.appId && options.appIdFromEnv) {
    throw new Error("不能同时指定 --app-id 与 --app-id-from-env。");
  }
  if (options.secretStdin && options.secretFromEnv) {
    throw new Error("不能同时指定 --secret-stdin 与 --secret-from-env。");
  }

  const hasExplicit = Boolean(options.appId || options.appIdFromEnv || options.secretStdin || options.secretFromEnv);
  let appId = options.appId?.trim() || (options.appIdFromEnv ? readEnvValueOrThrow(options.appIdFromEnv, "App ID ") : undefined);
  let appSecret = options.secretFromEnv
    ? readEnvValueOrThrow(options.secretFromEnv, "App Secret ")
    : options.secretStdin
      ? await readSecretFromStdin()
      : undefined;

  if (!hasExplicit && (!stdin.isTTY || !stdout.isTTY)) {
    if (options.allowSkipInTty) return undefined;
    throw new Error("非交互终端必须通过 --app-id / --app-id-from-env 与 --secret-stdin / --secret-from-env 提供凭据。");
  }

  if (!appId) {
    if (!stdin.isTTY || !stdout.isTTY) {
      throw new Error("缺少飞书 App ID。请提供 --app-id <id> 或 --app-id-from-env <ENV>。");
    }
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const hint = options.allowSkipInTty ? "（直接回车跳过，稍后用 di channel feishu auth 录入）" : "";
      const entered = (await rl.question(`请输入飞书实例 "${options.instanceName}" 的 App ID${hint}: `)).trim();
      if (!entered) {
        if (options.allowSkipInTty) return undefined;
        throw new Error("App ID 不能为空。");
      }
      appId = entered;
    } finally {
      rl.close();
    }
  }

  if (!appSecret) {
    appSecret = await readSecretFromTty(
      `请输入飞书实例 "${options.instanceName}" 的 App Secret（输入不回显，将写入 0600 权限环境文件）：`,
    );
  }

  return { appId, appSecret };
}

function printProbeResult(name: string, result: FeishuProbeResult): void {
  if (result.ok) {
    const bot = result.botName ? ` · 机器人：${result.botName}` : "";
    console.log(`  [✓] feishu:${name} (${result.domain})${bot} (${result.elapsedMs}ms)`);
    if (result.warning) console.log(`      ! ${result.warning}`);
  } else {
    console.log(`  [✗] feishu:${name} (${result.domain}): ${result.error} (${result.elapsedMs}ms)`);
  }
}

export function registerChannelCommand(program: Command): void {
  const channel = program
    .command("channel")
    .description("管理远程渠道机器人实例、凭据与连通测试")
    .option("--data-dir <path>", "数据目录")
    .option("--config <path>", "service.json 路径");
  channel.action(() => channel.outputHelp());

  channel.command("list")
    .description("列出所有远程渠道实例与凭据状态")
    .option("--env-file <path>", "环境变量文件路径（默认自动加载 {dataDir}/config/daemon.env）")
    .option("--json", "输出 JSON 格式")
    .action(async function (this: Command, options: { envFile?: string; json?: boolean }) {
      const paths = globalPaths(this, {});
      const envLoaded = await loadEffectiveEnv({ dataDir: paths.dataDir, envFile: options.envFile });
      const config = await loadServiceConfig(paths, envLoaded.env);
      const feishu = summarizeFeishuInstances(config.channels.feishu.instances, envLoaded.env);
      if (options.json) {
        console.log(JSON.stringify({ dataDir: config.dataDir, envFile: envLoaded.path, feishu }, null, 2));
        return;
      }
      printFeishuList(feishu, envLoaded.path);
    });

  const feishu = channel.command("feishu").description("管理飞书多机器人应用实例");
  feishu.action(() => feishu.outputHelp());

  feishu.command("list")
    .description("列出所有飞书机器人实例、策略、角色设定和凭据状态")
    .option("--env-file <path>", "环境变量文件路径（默认自动加载 {dataDir}/config/daemon.env）")
    .option("--json", "输出 JSON 格式")
    .action(async function (this: Command, options: { envFile?: string; json?: boolean }) {
      const paths = globalPaths(this, {});
      const envLoaded = await loadEffectiveEnv({ dataDir: paths.dataDir, envFile: options.envFile });
      const config = await loadServiceConfig(paths, envLoaded.env);
      const entries = summarizeFeishuInstances(config.channels.feishu.instances, envLoaded.env);
      if (options.json) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }
      printFeishuList(entries, envLoaded.path);
    });

  feishu.command("add")
    .description("添加飞书机器人实例（不传参数时在终端进入交互式向导）")
    .argument("[name]", "实例名称（小写字母、数字、下划线或连字符，如 research、ops）")
    .option("--description <text>", "机器人用途备注")
    .option("--group-mode <mode>", "群聊策略（disabled|mention|open）")
    .option("--no-reply-in-thread", "群聊回复不自动进入话题")
    .option("--domain <domain>", "服务区域（feishu|lark）")
    .option("--disabled", "添加后暂不启用")
    .option("--default-model <provider/model>", "该机器人新用户的默认模型")
    .option("--system-prompt <text>", "该机器人的附加角色/系统提示词")
    .option("--system-prompt-file <path>", "从文件读取该机器人的附加角色/系统提示词")
    .option("--default-tools <tools>", `逗号分隔的初始默认工具（${ALLOWED_DEFAULT_TOOLS.join(",")}）`)
    .option("--template-dir <path>", "该机器人新用户初始化资源模板目录（相对 {dataDir}/config 或绝对路径）")
    .option("--preset <name>", `启用内置模板预设并自动绑定 templateDir（支持：${SUPPORTED_TEMPLATE_PRESETS.join(", ")}）`)
    .option("--refresh-preset", "配合 --preset 使用：将存在本地差异或旧版本的模板文件备份后更新至当前内置版本")
    .option("--browser", "为该机器人启用内置浏览器能力（覆盖全局 browser.enabled）")
    .option("--no-browser", "为该机器人显式禁用内置浏览器能力（覆盖全局 browser.enabled）")
    .option("--app-id-env <envName>", "自定义 App ID 环境变量名")
    .option("--app-secret-env <envName>", "自定义 App Secret 环境变量名")
    .option("--app-id <id>", "飞书 App ID（写入 0600 权限 daemon.env，不写入 service.json）")
    .option("--app-id-from-env <envName>", "从指定环境变量读取 App ID 写入 daemon.env")
    .option("--secret-stdin", "从标准输入读取 App Secret 写入 daemon.env")
    .option("--secret-from-env <envName>", "从指定环境变量读取 App Secret 写入 daemon.env")
    .option("--skip-auth", "跳过凭据录入，稍后再执行 di channel feishu auth")
    .option("--env-file <path>", "保存凭据的目标环境文件（默认 {dataDir}/config/daemon.env）")
    .option("--verify", "保存凭据后立即向飞书开放平台校验连通性")
    .option("--force", "允许覆盖已存在的同名实例")
    .action(async function (this: Command, nameArg: string | undefined, options: {
      description?: string;
      groupMode?: "disabled" | "mention" | "open";
      replyInThread: boolean;
      domain?: "feishu" | "lark";
      disabled?: boolean;
      defaultModel?: string;
      systemPrompt?: string;
      systemPromptFile?: string;
      defaultTools?: string;
      templateDir?: string;
      preset?: string;
      refreshPreset?: boolean;
      browser?: boolean;
      appIdEnv?: string;
      appSecretEnv?: string;
      appId?: string;
      appIdFromEnv?: string;
      secretStdin?: boolean;
      secretFromEnv?: string;
      skipAuth?: boolean;
      envFile?: string;
      verify?: boolean;
      force?: boolean;
    }) {
      const paths = globalPaths(this, {});
      let envLoaded: Awaited<ReturnType<typeof loadEffectiveEnv>>;
      try {
        envLoaded = await loadEffectiveEnv({ dataDir: paths.dataDir, envFile: options.envFile });
      } catch (error) {
        if (options.envFile && /\bENOENT\b|no such file/i.test(error instanceof Error ? error.message : String(error))) {
          envLoaded = { explicit: true, env: { ...process.env }, loadedKeys: [] };
        } else {
          throw error;
        }
      }
      const { dataDir } = resolveServicePaths(paths, envLoaded.env);
      const existingConfig = await loadServiceConfig(paths, envLoaded.env);

      let instanceName = nameArg?.trim();
      let description = options.description?.trim();
      let domain = options.domain;
      let groupMode = options.groupMode;
      let replyInThread = options.replyInThread;
      let defaultModel = options.defaultModel?.trim();
      let systemPrompt = await resolvePromptText(options.systemPrompt, options.systemPromptFile);
      const defaultTools = options.defaultTools ? parseToolsOption(options.defaultTools) : undefined;
      let templateDir = options.templateDir?.trim() || undefined;
      let presetName = options.preset?.trim() || undefined;
      if (templateDir && presetName) {
        throw new Error("不能同时指定 --template-dir 与 --preset。");
      }
      if (presetName && !isTemplatePresetName(presetName)) {
        throw new Error(`未知模板预设: ${presetName}（当前支持：${SUPPORTED_TEMPLATE_PRESETS.join(", ")}）`);
      }
      if (options.refreshPreset && !presetName && instanceName) {
        throw new Error("--refresh-preset 必须配合 --preset 使用。");
      }

      // 交互式向导：仅当未提供实例名称时触发
      if (!instanceName) {
        if (!stdin.isTTY || !stdout.isTTY) {
          throw new Error("缺少实例名称。用法: di channel feishu add <name> [options]");
        }
        const rl = createInterface({ input: stdin, output: stdout });
        try {
          console.log("飞书机器人实例配置向导（非秘密配置写入 service.json，凭据写入 0600 权限 daemon.env）");
          for (;;) {
            const inputName = await askLine(rl, "实例名称（如 default、research、ops）");
            try {
              validateFeishuInstanceName(inputName);
              if (existingConfig.channels.feishu.instances[inputName] && !options.force) {
                console.log(`飞书实例已存在: ${inputName}。请换一个名称，或使用 di channel feishu update ${inputName}。`);
                continue;
              }
              instanceName = inputName;
              break;
            } catch (error) {
              console.log(error instanceof Error ? error.message : String(error));
            }
          }
          description ??= (await askLine(rl, "用途备注（可选）")) || undefined;
          if (!domain) {
            const d = (await askLine(rl, "服务区域 (feishu / lark)", "feishu")).toLowerCase();
            if (d !== "feishu" && d !== "lark") throw new Error("服务区域仅支持 feishu 或 lark。");
            domain = d;
          }
          if (!groupMode) {
            const g = (await askLine(rl, "群聊模式 (disabled / mention / open)", "disabled")).toLowerCase();
            if (g !== "disabled" && g !== "mention" && g !== "open") throw new Error("群聊模式仅支持 disabled、mention 或 open。");
            groupMode = g;
          }
          if (groupMode !== "disabled") {
            const t = (await askLine(rl, "群聊回复自动进入话题？(y/n)", "y")).toLowerCase();
            replyInThread = t !== "n" && t !== "no";
          }
          defaultModel ??= (await askLine(rl, "专属默认模型 <provider>/<modelId>（可选，留空沿用全局默认）")) || undefined;
          systemPrompt ??= (await askLine(rl, "附加角色提示词（可选，留空不设）")) || undefined;
          if (!templateDir && !presetName) {
            const p = (await askLine(rl, "启用内置个人助理模板（人格 Soul + 长期记忆）？(y/n)", "y")).toLowerCase();
            if (p !== "n" && p !== "no") presetName = PERSONAL_ASSISTANT_PRESET;
          }
        } finally {
          rl.close();
        }
      }

      validateFeishuInstanceName(instanceName);
      if (options.refreshPreset && !presetName) {
        throw new Error("--refresh-preset 必须配合 --preset 使用。");
      }
      if (existingConfig.channels.feishu.instances[instanceName] && !options.force) {
        throw new Error(`飞书实例已存在: ${instanceName}。如需修改请使用 di channel feishu update ${instanceName}，或加 --force 覆盖。`);
      }
      const finalGroupMode = groupMode ?? "disabled";
      if (!["disabled", "mention", "open"].includes(finalGroupMode)) {
        throw new Error(`无效的 group-mode: ${finalGroupMode}（支持 disabled、mention、open）`);
      }
      const finalDomain = domain ?? "feishu";
      if (!["feishu", "lark"].includes(finalDomain)) {
        throw new Error(`无效的 domain: ${finalDomain}（支持 feishu、lark）`);
      }
      const defaultEnvNames = defaultFeishuEnvNames(instanceName);
      const appIdEnv = options.appIdEnv ?? defaultEnvNames.appIdEnv;
      const appSecretEnv = options.appSecretEnv ?? defaultEnvNames.appSecretEnv;
      if (!ENV_VAR_NAME_PATTERN.test(appIdEnv)) throw new Error(`无效的 app-id-env: ${appIdEnv}`);
      if (!ENV_VAR_NAME_PATTERN.test(appSecretEnv)) throw new Error(`无效的 app-secret-env: ${appSecretEnv}`);

      const targetEnvFile = resolve(options.envFile ?? defaultEnvFilePath(dataDir));
      let savedCreds: { appId: string; appSecret: string } | undefined;
      if (!options.skipAuth) {
        savedCreds = await collectCredentials({
          instanceName,
          appId: options.appId,
          appIdFromEnv: options.appIdFromEnv,
          secretStdin: options.secretStdin,
          secretFromEnv: options.secretFromEnv,
          allowSkipInTty: true,
        });
      }

      const resolvedTemplateDir = templateDir ?? (presetName && isTemplatePresetName(presetName) ? `templates/${presetName}` : undefined);
      const browserFlagSet = this.getOptionValueSource("browser") === "cli";
      const entry: FeishuFileConfig = {
        enabled: !options.disabled,
        groupMode: finalGroupMode,
        replyInThread,
        appIdEnv,
        appSecretEnv,
        ...(finalDomain !== "feishu" ? { domain: finalDomain } : {}),
        ...(description ? { description } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(defaultTools ? { defaultTools } : {}),
        ...(resolvedTemplateDir ? { templateDir: resolvedTemplateDir } : {}),
        ...(browserFlagSet && options.browser !== undefined ? { browserEnabled: options.browser } : {}),
      };

      const effectiveAppId = savedCreds?.appId ?? envLoaded.env[appIdEnv]?.trim();
      if (entry.enabled && effectiveAppId) {
        const conflicts = findFeishuInstancesByAppId(existingConfig.channels.feishu.instances, effectiveAppId, envLoaded.env, {
          domain: finalDomain,
          excludeInstanceId: instanceName,
          enabledOnly: true,
        });
        if (conflicts.length > 0) {
          throw new Error(
            `飞书 App ID (${effectiveAppId}) 已被已启用实例 ${conflicts.join("、")} 使用。同一飞书应用不能同时启用多个实例；请先执行 di channel feishu remove ${conflicts[0]}（或 disable），或添加 --disabled 参数。`,
          );
        }
      }

      const { configPath, current } = await mutateFeishuInstanceConfig(paths, instanceName, (existing) => {
        if (existing && !options.force) {
          throw new Error(`飞书实例已存在: ${instanceName}。如需修改请使用 di channel feishu update ${instanceName}，或加 --force 覆盖。`);
        }
        return entry;
      }, envLoaded.env);

      if (presetName && isTemplatePresetName(presetName)) {
        const materialized = await materializeTemplatePreset(dataDir, presetName, {
          refresh: Boolean(options.refreshPreset),
        });
        for (const line of formatMaterializedTemplateLines(materialized, {
          refreshHintCommand: `di channel feishu update ${instanceName} --preset ${presetName} --refresh-preset`,
        })) {
          console.log(line);
        }
      }

      if (savedCreds) {
        await upsertEnvFile(targetEnvFile, {
          [appIdEnv]: savedCreds.appId,
          [appSecretEnv]: savedCreds.appSecret,
        });
      }

      console.log(`已保存飞书实例：${instanceName}（${configPath}）`);
      console.log(`  状态：${current?.enabled ? "已启用" : "已停用"} · 区域：${finalDomain} · 群聊：${finalGroupMode}`);
      console.log(`  凭据变量：${appIdEnv}, ${appSecretEnv}`);
      if (savedCreds) {
        console.log(`  凭据文件：已安全写入 ${targetEnvFile}（0600 权限）`);
      } else {
        console.log(`  凭据尚未录入：请执行 di channel feishu auth ${instanceName}`);
      }
      await warnIfModelUnknown(dataDir, defaultModel);

      if (options.verify) {
        if (!savedCreds) {
          throw new Error("未提供凭据，无法执行 --verify 连通校验。");
        }
        const probe = await probeFeishuCredentials({
          appId: savedCreds.appId,
          appSecret: savedCreds.appSecret,
          domain: finalDomain,
        });
        printProbeResult(instanceName, probe);
        if (!probe.ok) process.exitCode = 1;
      }

      console.log("提示：若服务已在运行，执行 di service reload 即可热生效（在线会话不断线）。");
    });

  feishu.command("update")
    .description("修改已有飞书机器人实例的策略或角色配置")
    .argument("<name>", "实例名称")
    .option("--description <text>", "更新用途备注")
    .option("--clear-description", "清除用途备注")
    .option("--group-mode <mode>", "群聊策略（disabled|mention|open）")
    .option("--reply-in-thread", "开启群聊话题回复")
    .option("--no-reply-in-thread", "关闭群聊话题回复")
    .option("--domain <domain>", "服务区域（feishu|lark）")
    .option("--default-model <provider/model>", "设置该机器人新用户的默认模型")
    .option("--clear-default-model", "清除机器人专属默认模型（回退到全局默认）")
    .option("--system-prompt <text>", "设置附加角色/系统提示词")
    .option("--system-prompt-file <path>", "从文件读取附加角色/系统提示词")
    .option("--clear-system-prompt", "清除附加角色/系统提示词")
    .option("--default-tools <tools>", `设置默认工具集（${ALLOWED_DEFAULT_TOOLS.join(",")}）`)
    .option("--clear-default-tools", "清除机器人默认工具集覆盖")
    .option("--template-dir <path>", "设置资源模板目录")
    .option("--preset <name>", `启用内置模板预设并自动绑定 templateDir（支持：${SUPPORTED_TEMPLATE_PRESETS.join(", ")}）`)
    .option("--refresh-preset", "配合 --preset 使用：将存在本地差异或旧版本的模板文件备份后更新至当前内置版本")
    .option("--clear-template-dir", "清除资源模板目录")
    .option("--browser", "为该机器人启用内置浏览器能力（覆盖全局 browser.enabled）")
    .option("--no-browser", "为该机器人显式禁用内置浏览器能力（覆盖全局 browser.enabled）")
    .option("--clear-browser", "清除机器人浏览器开关覆盖（恢复沿用全局 browser.enabled）")
    .option("--app-id-env <envName>", "修改 App ID 环境变量名")
    .option("--app-secret-env <envName>", "修改 App Secret 环境变量名")
    .option("--env-file <path>", "环境变量文件路径（用于校验 App ID 冲突）")
    .action(async function (this: Command, name: string, options: {
      description?: string;
      clearDescription?: boolean;
      groupMode?: "disabled" | "mention" | "open";
      replyInThread?: boolean;
      domain?: "feishu" | "lark";
      defaultModel?: string;
      clearDefaultModel?: boolean;
      systemPrompt?: string;
      systemPromptFile?: string;
      clearSystemPrompt?: boolean;
      defaultTools?: string;
      clearDefaultTools?: boolean;
      templateDir?: string;
      preset?: string;
      refreshPreset?: boolean;
      clearTemplateDir?: boolean;
      browser?: boolean;
      clearBrowser?: boolean;
      appIdEnv?: string;
      appSecretEnv?: string;
      envFile?: string;
    }) {
      const paths = globalPaths(this, {});
      const envLoaded = await loadEffectiveEnv({ dataDir: paths.dataDir, envFile: options.envFile });
      const { dataDir } = resolveServicePaths(paths, envLoaded.env);
      const nextPrompt = await resolvePromptText(options.systemPrompt, options.systemPromptFile);
      const nextTools = options.defaultTools ? parseToolsOption(options.defaultTools) : undefined;
      const replyInThreadSet = this.getOptionValueSource("replyInThread") === "cli";
      const browserFlagSet = this.getOptionValueSource("browser") === "cli";
      if (browserFlagSet && options.clearBrowser) {
        throw new Error("--browser / --no-browser 不能与 --clear-browser 同时使用。");
      }
      const presetRaw = options.preset?.trim();
      if (presetRaw && (options.templateDir !== undefined || options.clearTemplateDir)) {
        throw new Error("--preset 不能与 --template-dir 或 --clear-template-dir 同时使用。");
      }
      if (presetRaw && !isTemplatePresetName(presetRaw)) {
        throw new Error(`未知模板预设: ${presetRaw}（当前支持：${SUPPORTED_TEMPLATE_PRESETS.join(", ")}）`);
      }
      if (options.refreshPreset && !presetRaw) {
        throw new Error("--refresh-preset 必须配合 --preset 使用。");
      }

      const existingConfig = await loadServiceConfig(paths, envLoaded.env);
      const existingInst = existingConfig.channels.feishu.instances[name];
      if (!existingInst) throw new Error(`飞书实例不存在: ${name}`);
      const nextDomain = options.domain ?? existingInst.domain ?? "feishu";
      const nextAppIdEnv = options.appIdEnv ?? existingInst.appIdEnv;
      const effectiveAppId = envLoaded.env[nextAppIdEnv]?.trim();
      if (existingInst.enabled && effectiveAppId) {
        const conflicts = findFeishuInstancesByAppId(existingConfig.channels.feishu.instances, effectiveAppId, envLoaded.env, {
          domain: nextDomain,
          excludeInstanceId: name,
          enabledOnly: true,
        });
        if (conflicts.length > 0) {
          throw new Error(
            `飞书 App ID (${effectiveAppId}) 已被已启用实例 ${conflicts.join("、")} 使用，无法修改为冲突配置。`,
          );
        }
      }

      const resolvedTemplateDir = presetRaw && isTemplatePresetName(presetRaw) ? `templates/${presetRaw}` : undefined;

      const { configPath, current } = await mutateFeishuInstanceConfig(paths, name, (existing) => {
        if (!existing) throw new Error(`飞书实例不存在: ${name}`);
        const next: FeishuFileConfig = { ...existing };
        if (options.clearDescription) delete next.description;
        else if (options.description !== undefined) next.description = options.description.trim();
        if (options.groupMode !== undefined) next.groupMode = options.groupMode;
        if (replyInThreadSet && options.replyInThread !== undefined) next.replyInThread = options.replyInThread;
        if (options.domain !== undefined) {
          if (options.domain === "feishu") delete next.domain;
          else next.domain = options.domain;
        }
        if (options.clearDefaultModel) delete next.defaultModel;
        else if (options.defaultModel !== undefined) next.defaultModel = options.defaultModel.trim();
        if (options.clearSystemPrompt) delete next.systemPrompt;
        else if (nextPrompt !== undefined) next.systemPrompt = nextPrompt;
        if (options.clearDefaultTools) delete next.defaultTools;
        else if (nextTools !== undefined) next.defaultTools = nextTools;
        if (options.clearTemplateDir) delete next.templateDir;
        else if (resolvedTemplateDir !== undefined) next.templateDir = resolvedTemplateDir;
        else if (options.templateDir !== undefined) next.templateDir = options.templateDir.trim();
        if (options.clearBrowser) delete next.browserEnabled;
        else if (browserFlagSet && options.browser !== undefined) next.browserEnabled = options.browser;
        if (options.appIdEnv !== undefined) next.appIdEnv = options.appIdEnv;
        if (options.appSecretEnv !== undefined) next.appSecretEnv = options.appSecretEnv;
        return next;
      }, envLoaded.env);

      if (presetRaw && isTemplatePresetName(presetRaw)) {
        const materialized = await materializeTemplatePreset(dataDir, presetRaw, {
          refresh: Boolean(options.refreshPreset),
        });
        for (const line of formatMaterializedTemplateLines(materialized, {
          refreshHintCommand: `di channel feishu update ${name} --preset ${presetRaw} --refresh-preset`,
        })) {
          console.log(line);
        }
      }

      console.log(`已更新飞书实例：${name}（${configPath}）`);
      await warnIfModelUnknown(dataDir, current?.defaultModel);
      console.log("提示：若服务已在运行，执行 di service reload 即可热生效（在线会话不断线）。");
    });

  feishu.command("auth")
    .description("安全写入或更新指定飞书机器人实例的 App ID 与 App Secret（写入 0600 权限 daemon.env）")
    .argument("<name>", "实例名称")
    .option("--app-id <id>", "飞书 App ID")
    .option("--app-id-from-env <envName>", "从指定环境变量读取 App ID")
    .option("--secret-stdin", "从标准输入读取 App Secret")
    .option("--secret-from-env <envName>", "从指定环境变量读取 App Secret")
    .option("--env-file <path>", "目标环境文件路径（默认 {dataDir}/config/daemon.env）")
    .option("--verify", "保存后立即校验飞书凭据连通性")
    .action(async function (this: Command, name: string, options: {
      appId?: string;
      appIdFromEnv?: string;
      secretStdin?: boolean;
      secretFromEnv?: string;
      envFile?: string;
      verify?: boolean;
    }) {
      const paths = globalPaths(this, {});
      const config = await loadServiceConfig(paths);
      const instance = config.channels.feishu.instances[name];
      if (!instance) {
        throw new Error(`飞书实例不存在: ${name}。请先执行 di channel feishu add ${name}。`);
      }

      const creds = await collectCredentials({
        instanceName: name,
        appId: options.appId,
        appIdFromEnv: options.appIdFromEnv,
        secretStdin: options.secretStdin,
        secretFromEnv: options.secretFromEnv,
        allowSkipInTty: false,
      });
      if (!creds) throw new Error("未提供凭据。");

      let envLoaded: Awaited<ReturnType<typeof loadEffectiveEnv>>;
      try {
        envLoaded = await loadEffectiveEnv({ dataDir: config.dataDir, envFile: options.envFile });
      } catch (error) {
        if (options.envFile && /\bENOENT\b|no such file/i.test(error instanceof Error ? error.message : String(error))) {
          envLoaded = { explicit: true, env: { ...process.env }, loadedKeys: [] };
        } else {
          throw error;
        }
      }
      if (instance.enabled) {
        const conflicts = findFeishuInstancesByAppId(config.channels.feishu.instances, creds.appId, envLoaded.env, {
          domain: instance.domain ?? "feishu",
          excludeInstanceId: name,
          enabledOnly: true,
        });
        if (conflicts.length > 0) {
          throw new Error(
            `飞书 App ID (${creds.appId}) 已被已启用实例 ${conflicts.join("、")} 使用。同一飞书应用不能同时启用多个实例；请先停用或移除 ${conflicts[0]}。`,
          );
        }
      }

      const targetEnvFile = resolve(options.envFile ?? defaultEnvFilePath(config.dataDir));
      await upsertEnvFile(targetEnvFile, {
        [instance.appIdEnv]: creds.appId,
        [instance.appSecretEnv]: creds.appSecret,
      });
      console.log(`已安全保存飞书实例 "${name}" 凭据到 ${targetEnvFile}（${instance.appIdEnv}, ${instance.appSecretEnv}，0600 权限）。`);

      if (options.verify) {
        const probe = await probeFeishuCredentials({
          appId: creds.appId,
          appSecret: creds.appSecret,
          domain: instance.domain,
        });
        printProbeResult(name, probe);
        if (!probe.ok) process.exitCode = 1;
      }
      console.log("提示：若服务已在运行，执行 di service reload 即可使新凭据热生效。");
    });

  feishu.command("enable")
    .description("启用指定飞书机器人实例")
    .argument("<name>", "实例名称")
    .option("--env-file <path>", "环境变量文件路径（用于校验 App ID 冲突）")
    .action(async function (this: Command, name: string, options: { envFile?: string }) {
      const paths = globalPaths(this, {});
      const envLoaded = await loadEffectiveEnv({ dataDir: paths.dataDir, envFile: options.envFile });
      const config = await loadServiceConfig(paths, envLoaded.env);
      const target = config.channels.feishu.instances[name];
      if (!target) throw new Error(`飞书实例不存在: ${name}`);
      const appId = envLoaded.env[target.appIdEnv]?.trim();
      if (appId) {
        const conflicts = findFeishuInstancesByAppId(config.channels.feishu.instances, appId, envLoaded.env, {
          domain: target.domain ?? "feishu",
          excludeInstanceId: name,
          enabledOnly: true,
        });
        if (conflicts.length > 0) {
          throw new Error(
            `无法启用 ${name}：飞书 App ID (${appId}) 已被已启用实例 ${conflicts.join("、")} 使用，请先停用或移除 ${conflicts[0]}。`,
          );
        }
      }
      const { configPath } = await mutateFeishuInstanceConfig(paths, name, (existing) => {
        if (!existing) throw new Error(`飞书实例不存在: ${name}`);
        return { ...existing, enabled: true };
      }, envLoaded.env);
      console.log(`已启用飞书实例：${name}（${configPath}）。若服务已在运行，执行 di service reload 即可建立连接。`);
    });

  feishu.command("disable")
    .description("停用指定飞书机器人实例（保留配置与用户数据）")
    .argument("<name>", "实例名称")
    .action(async function (this: Command, name: string) {
      const paths = globalPaths(this, {});
      const { configPath } = await mutateFeishuInstanceConfig(paths, name, (existing) => {
        if (!existing) throw new Error(`飞书实例不存在: ${name}`);
        return { ...existing, enabled: false };
      });
      console.log(`已停用飞书实例：${name}（${configPath}）。若服务已在运行，执行 di service reload 即可优雅断开连接。`);
    });

  feishu.command("remove")
    .description("从 service.json 移除飞书机器人实例（不删除历史用户家目录）")
    .argument("<name>", "实例名称")
    .option("--purge-env", "同步清理 daemon.env 中仅属于该实例的凭据环境变量")
    .option("--env-file <path>", "配合 --purge-env 指定环境文件路径（默认 {dataDir}/config/daemon.env）")
    .action(async function (this: Command, name: string, options: { purgeEnv?: boolean; envFile?: string }) {
      const paths = globalPaths(this, {});
      const { dataDir } = resolveServicePaths(paths, process.env);
      const { configPath, previous, allInstances } = await mutateFeishuInstanceConfig(paths, name, (existing) => {
        if (!existing) throw new Error(`飞书实例不存在: ${name}`);
        return undefined;
      });
      console.log(`已移除飞书实例：${name}（${configPath}）。`);
      if (options.purgeEnv && previous) {
        const stillUsed = new Set<string>();
        for (const other of Object.values(allInstances)) {
          stillUsed.add(other.appIdEnv);
          stillUsed.add(other.appSecretEnv);
        }
        const removable = [previous.appIdEnv, previous.appSecretEnv].filter((key) => !stillUsed.has(key));
        const targetEnvFile = resolve(options.envFile ?? defaultEnvFilePath(dataDir));
        const removedKeys = removable.length > 0 ? await removeEnvFileKeys(targetEnvFile, removable) : [];
        if (removedKeys.length > 0) {
          console.log(`已从 ${targetEnvFile} 清理环境变量：${removedKeys.join(", ")}`);
        }
      }
      console.log("提示：若服务已在运行，执行 di service reload 即可停止该实例连接。");
    });

  feishu.command("test")
    .description("向飞书开放平台实测一个或全部已启用实例的凭据有效性")
    .argument("[name]", "实例名称；省略时测试全部已启用实例")
    .option("--env-file <path>", "环境变量文件路径（默认自动加载 {dataDir}/config/daemon.env）")
    .option("--json", "输出 JSON 格式结果")
    .action(async function (this: Command, name: string | undefined, options: { envFile?: string; json?: boolean }) {
      const paths = globalPaths(this, {});
      const envLoaded = await loadEffectiveEnv({ dataDir: paths.dataDir, envFile: options.envFile });
      const config = await loadServiceConfig(paths, envLoaded.env);

      const targets: Array<[string, FeishuInstanceConfig]> = name
        ? (() => {
            const found = config.channels.feishu.instances[name];
            if (!found) throw new Error(`飞书实例不存在: ${name}`);
            return [[name, found]];
          })()
        : Object.entries(config.channels.feishu.instances).filter(([, instance]) => instance.enabled);

      if (targets.length === 0) {
        throw new Error("没有可测试的已启用飞书实例。可指定实例名称或先启用至少一个实例。");
      }

      const results: Array<{ name: string; result: FeishuProbeResult }> = [];
      for (const [instanceName, instance] of targets) {
        const appId = envLoaded.env[instance.appIdEnv]?.trim();
        const appSecret = envLoaded.env[instance.appSecretEnv]?.trim();
        if (!appId || !appSecret) {
          const missing = [!appId ? instance.appIdEnv : "", !appSecret ? instance.appSecretEnv : ""].filter(Boolean);
          results.push({
            name: instanceName,
            result: {
              ok: false,
              domain: instance.domain ?? "feishu",
              error: `缺少环境变量：${missing.join(", ")}`,
              elapsedMs: 0,
            },
          });
          continue;
        }
        const probe = await probeFeishuCredentials({ appId, appSecret, domain: instance.domain });
        results.push({ name: instanceName, result: probe });
      }

      if (options.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        console.log(`飞书凭据连通测试（共 ${results.length} 个实例）：`);
        for (const item of results) printProbeResult(item.name, item.result);
      }

      if (results.some((item) => !item.result.ok)) {
        process.exitCode = 1;
      }
    });
}
