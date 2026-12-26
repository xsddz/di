import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { PiService, type GlobalModelDefinitionInput, type ProviderProtocol } from "@di/core";
import { readSecretFromTty } from "../channels/cli/secret-prompt.js";
import {
  runTtySelect,
  sortDiscoveredModels,
  type TtySelectOptions,
} from "../channels/cli/tty-select.js";
import { probeFeishuCredentials, type FeishuProbeResult } from "../channels/feishu/feishu-probe.js";
import {
  readSavedDefaultDataDir,
  recommendedDefaultDataDir,
  saveDefaultDataDir,
} from "../config/cli-defaults.js";
import {
  applyEffectiveEnvToProcess,
  defaultEnvFilePath,
  loadEffectiveEnv,
  upsertEnvFile,
} from "../config/env-file.js";
import {
  defaultFeishuEnvNames,
  findFeishuInstancesByAppId,
  loadServiceConfig,
  mutateFeishuInstanceConfig,
  mutateIsolationConfig,
  validateFeishuInstanceName,
  type IsolationMode,
} from "../config/service-config.js";
import {
  installService,
  resolveServiceTarget,
  showServiceStatus,
  type ServiceScope,
  type ServiceTarget,
} from "../service/service-manager.js";
import {
  formatMaterializedTemplateLines,
  materializeTemplatePreset,
  PERSONAL_ASSISTANT_PRESET,
} from "../templates/personal-assistant.js";
import { runDoctor, type DoctorReport } from "./doctor.js";
import { initializeDataDir } from "./init.js";

export interface SetupPrompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  secret(label: string, options?: { allowEmpty?: boolean; hint?: string }): Promise<string>;
  select(options: TtySelectOptions): Promise<string>;
  log(line?: string): void;
}

export interface SetupWizardDeps {
  probeFeishu?: typeof probeFeishuCredentials;
  runDoctorFn?: typeof runDoctor;
  installServiceFn?: typeof installService;
  resolveTargetFn?: typeof resolveServiceTarget;
  verifyServiceActiveFn?: (target: ServiceTarget) => Promise<{ active: boolean; output: string }>;
  smokeChatFn?: (dataDir: string) => Promise<{ ok: boolean; reply?: string; error?: string }>;
}

export interface SetupWizardOptions {
  dataDir?: string;
  saveDefault?: boolean;
  skipService?: boolean;
  serviceScope?: ServiceScope;
  isolationMode?: IsolationMode;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface SetupWizardResult {
  dataDir: string;
  isolationMode: IsolationMode;
  modelConfigured: boolean;
  defaultModel?: string;
  feishuConfigured: boolean;
  serviceInstalled: boolean;
  serviceActive?: boolean;
  doctorOk: boolean;
}

const POPULAR_BUILTIN_PROVIDERS = [
  { value: "anthropic", label: "anthropic", description: "Claude" },
  { value: "openai", label: "openai", description: "GPT" },
  { value: "google", label: "google", description: "Gemini" },
  { value: "deepseek", label: "deepseek", description: "DeepSeek" },
  { value: "openrouter", label: "openrouter", description: "OpenRouter" },
  { value: "__other__", label: "其他 Provider", description: "手动输入 ID（如 mistral、groq、xai）" },
] as const;

const PROTOCOL_OPTIONS: Array<{ value: ProviderProtocol; label: string; description: string }> = [
  { value: "openai-completions", label: "openai-completions", description: "推荐 · 适用于大多数中转 / Ollama / vLLM" },
  { value: "openai-responses", label: "openai-responses", description: "OpenAI Responses API" },
  { value: "anthropic-messages", label: "anthropic-messages", description: "Anthropic Messages API" },
  { value: "google-generative-ai", label: "google-generative-ai", description: "Google Gemini API" },
];

const MAX_DISCOVERED_MODELS = 200;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function style(code: string, text: string): string {
  if (!stdout.isTTY || process.env.NO_COLOR) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

const ui = {
  title: (text: string) => style("1", text),
  dim: (text: string) => style("2", text),
  accent: (text: string) => style("36", text),
  ok: (text: string) => `  ${style("32", "✓")} ${text}`,
  warn: (text: string) => `  ${style("33", "!")} ${text}`,
  err: (text: string) => `  ${style("31", "✗")} ${text}`,
  note: (text: string) => `  ${style("2", `· ${text}`)}`,
  step: (index: number, total: number, name: string) =>
    `${style("36", "◆")} ${style("1", `${index}/${total}  ${name}`)}`,
};

export function isLikelyPrivateBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1" || host === "::" || host.endsWith(".local") || host.endsWith(".internal")) return true;
    const match = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!match) return false;
    const a = Number(match[1]);
    const b = Number(match[2]);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
  } catch {
    return false;
  }
}

function createTtyPrompter(): SetupPrompter {
  return {
    async ask(question: string, defaultValue?: string): Promise<string> {
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        const suffix = defaultValue !== undefined && defaultValue !== "" ? ` ${ui.dim(`[${defaultValue}]`)}` : "";
        const answer = (await rl.question(`${ui.accent("?")} ${ui.title(question)}${suffix}: `)).trim();
        return answer || defaultValue || "";
      } finally {
        rl.close();
      }
    },
    async confirm(question: string, defaultYes = true): Promise<boolean> {
      const hint = defaultYes ? "[Y/n]" : "[y/N]";
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        const answer = (await rl.question(`${ui.accent("?")} ${ui.title(question)} ${ui.dim(hint)}: `)).trim().toLowerCase();
        if (!answer) return defaultYes;
        return answer === "y" || answer === "yes" || answer === "是";
      } finally {
        rl.close();
      }
    },
    async secret(label: string, options: { allowEmpty?: boolean; hint?: string } = {}): Promise<string> {
      const hint = options.hint ?? (options.allowEmpty ? "输入不回显，无鉴权可直接回车" : "输入不回显，粘贴后回车");
      const promptLine = `${ui.accent("?")} ${ui.title(label)} ${ui.dim(`(${hint})`)}: `;
      const value = await readSecretFromTty(promptLine, 1000, {
        allowEmpty: options.allowEmpty,
        inline: true,
      });
      if (stdout.isTTY) {
        stdout.write(`\x1b[1A\x1b[2K${style("32", "✔")} ${ui.title(label)} ${ui.dim("·")} ${value ? ui.accent("已录入") : ui.dim("已跳过")}\n`);
      }
      return value;
    },
    async select(options: TtySelectOptions): Promise<string> {
      return runTtySelect(options);
    },
    log(line = ""): void {
      console.log(line);
    },
  };
}

function printDoctorSummary(report: DoctorReport, log: (line?: string) => void): void {
  for (const check of report.checks) {
    if (check.status === "ok") log(ui.ok(`${check.name}: ${check.detail}`));
    else if (check.status === "warn") log(ui.warn(`${check.name}: ${check.detail}`));
    else log(ui.err(`${check.name}: ${check.detail}`));
    if (check.hint) log(ui.note(check.hint));
  }
}

async function defaultVerifyServiceActive(target: ServiceTarget): Promise<{ active: boolean; output: string }> {
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  return showServiceStatus(target);
}

async function defaultSmokeChat(dataDir: string): Promise<{ ok: boolean; reply?: string; error?: string }> {
  await applyEffectiveEnvToProcess({ dataDir });
  const service = new PiService({ dataDir, sessionMode: "memory" });
  try {
    const user = await service.getLocalUser();
    const reply = await service.handleUserMessage(user, "请只回复四个字：连接成功");
    if (reply.status?.state === "error") {
      return { ok: false, error: reply.text };
    }
    return { ok: true, reply: reply.text.trim() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await service.shutdown();
  }
}

async function chooseModelFromList(
  prompter: SetupPrompter,
  providerId: string,
  models: Array<{ id: string; name?: string }>,
): Promise<string> {
  if (models.length === 0) {
    for (;;) {
      const manual = (await prompter.ask("默认模型 ID")).trim();
      if (manual) return manual;
      prompter.log(ui.warn("模型 ID 不能为空"));
    }
  }
  const sorted = sortDiscoveredModels(models);
  return prompter.select({
    title: "默认模型",
    searchable: true,
    allowCustomInput: true,
    pageSize: 10,
    options: sorted.map((model) => ({
      value: model.id,
      label: model.id,
      ...(model.name && model.name !== model.id ? { description: model.name } : {}),
    })),
  });
}

async function configureBuiltInProvider(prompter: SetupPrompter, service: PiService): Promise<string | undefined> {
  const picked = await prompter.select({
    title: "Provider",
    options: POPULAR_BUILTIN_PROVIDERS,
    defaultValue: "anthropic",
  });
  let providerId = picked;
  if (picked === "__other__") {
    providerId = (await prompter.ask("Provider ID（如 mistral、groq、xai）")).trim().toLowerCase();
  }
  if (!providerId) throw new Error("Provider ID 不能为空。");

  const known = (await service.config.listKnownProviders()).find((item) => item.id === providerId);
  let needKey = true;
  if (known?.authConfigured) {
    needKey = await prompter.confirm(`${providerId} 已有凭据，是否更新 API Key？`, false);
  }
  if (needKey) {
    const apiKey = await prompter.secret(`${providerId} API Key`);
    const saved = await service.admin.setApiKey(providerId, apiKey);
    prompter.log(ui.ok(`已保存凭据（可用模型 ${saved.availableModelsCount} 个）`));
  }

  const proxyUrl = (await prompter.ask("Base URL 覆盖（直连官方请直接回车）", "")).trim();
  if (proxyUrl) {
    await service.admin.setBuiltInOverride(providerId, proxyUrl);
    prompter.log(ui.ok(`已设置 Base URL：${proxyUrl}`));
  }

  const runtime = await service.config.createGlobalModelRuntime();
  const providerModels = (await runtime.getAvailable())
    .filter((model) => model.provider === providerId)
    .map((model) => ({ id: model.id, name: model.name }));
  const chosenModelId = await chooseModelFromList(prompter, providerId, providerModels);
  const modelRef = `${providerId}/${chosenModelId}`;
  await service.admin.setDefaultModel(modelRef);
  prompter.log(ui.ok(`默认模型已设为 ${modelRef}`));
  return modelRef;
}

async function configureCustomProvider(prompter: SetupPrompter, service: PiService): Promise<string | undefined> {
  const knownProviders = await service.config.listKnownProviders();
  let providerId = "";
  for (;;) {
    const raw = (await prompter.ask("Provider ID（小写字母/数字）", "my-proxy")).trim().toLowerCase();
    if (!PROVIDER_ID_PATTERN.test(raw)) {
      prompter.log(ui.warn("仅支持小写字母、数字、点、下划线和连字符，且须以字母或数字开头"));
      continue;
    }
    const existing = knownProviders.find((item) => item.id === raw);
    if (existing && !existing.custom) {
      prompter.log(ui.warn(`“${raw}” 是内置 Provider，不能作为自定义 Provider ID；请换用其他名称（如 ${raw}-proxy）`));
      continue;
    }
    providerId = raw;
    break;
  }

  const protocol = (await prompter.select({
    title: "API 协议",
    options: PROTOCOL_OPTIONS,
    defaultValue: "openai-completions",
  })) as ProviderProtocol;

  let baseUrl = "";
  for (;;) {
    const raw = (await prompter.ask("Base URL（如 https://api.example.com/v1）")).trim();
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        baseUrl = raw.replace(/\/+$/, "");
        break;
      }
    } catch {
      // retry
    }
    prompter.log(ui.warn("请输入合法的 http:// 或 https:// 地址"));
  }

  const allowPrivate = isLikelyPrivateBaseUrl(baseUrl);
  const apiKey = await prompter.secret("API Key", {
    allowEmpty: true,
    hint: allowPrivate ? "输入不回显，本地免鉴权可直接回车" : "输入不回显，粘贴后回车",
  });
  if (apiKey) {
    await service.admin.setApiKey(providerId, apiKey);
  }

  let discovered: Array<{ id: string; name?: string }> = [];
  try {
    prompter.log(ui.note("正在获取模型列表…"));
    discovered = await service.admin.discoverProviderModels({
      baseUrl,
      protocol,
      ...(apiKey ? { providerId } : {}),
      allowPrivate,
    });
    if (discovered.length > 0) {
      prompter.log(ui.ok(`获取到 ${discovered.length} 个模型`));
    }
  } catch (error) {
    prompter.log(ui.warn(`未能自动获取模型列表（${error instanceof Error ? error.message : String(error)}），请手动填写`));
  }

  let models: GlobalModelDefinitionInput[] = [];
  let defaultModelId = "";
  if (discovered.length > 0) {
    const sorted = sortDiscoveredModels(discovered);
    const picked = await chooseModelFromList(prompter, providerId, sorted);
    defaultModelId = picked;
    const seen = new Set<string>();
    const combined = [
      ...sorted.slice(0, MAX_DISCOVERED_MODELS),
      ...(sorted.some((m) => m.id === picked) ? [] : [{ id: picked }]),
    ];
    for (const item of combined) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      models.push({ id: item.id, ...(item.name ? { name: item.name } : {}) });
    }
  } else {
    let rawIds = "";
    for (;;) {
      rawIds = (await prompter.ask("模型 ID（多个用逗号分隔）")).trim();
      if (rawIds.split(",").map((s) => s.trim()).filter(Boolean).length > 0) break;
      prompter.log(ui.warn("至少填写一个模型 ID"));
    }
    const reasoning = await prompter.confirm("支持 reasoning？", false);
    const vision = await prompter.confirm("支持 vision？", true);
    const ids = [...new Set(rawIds.split(",").map((s) => s.trim()).filter(Boolean))];
    models = ids.map((id) => ({
      id,
      ...(reasoning ? { reasoning: true } : {}),
      ...(vision ? { input: ["text", "image"] as Array<"text" | "image"> } : {}),
    }));
    defaultModelId = ids[0]!;
  }

  await service.admin.setCustomProvider({
    id: providerId,
    baseUrl,
    protocol,
    models,
  });
  if (!apiKey) {
    await service.admin.setApiKey(providerId, "local-placeholder");
  }
  const modelRef = `${providerId}/${defaultModelId}`;
  await service.admin.setDefaultModel(modelRef);
  prompter.log(ui.ok(`已保存 ${providerId}（${models.length} 个模型），默认 ${modelRef}`));
  return modelRef;
}

async function configureFeishuStep(
  prompter: SetupPrompter,
  dataDir: string,
  probeFeishu: typeof probeFeishuCredentials,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const envLoaded = await loadEffectiveEnv({ dataDir }, env);
  const config = await loadServiceConfig({ dataDir }, envLoaded.env);
  const existingAll = Object.entries(config.channels.feishu.instances);
  const existingReady = existingAll.filter(
    ([, item]) => item.enabled && Boolean(envLoaded.env[item.appIdEnv]?.trim()) && Boolean(envLoaded.env[item.appSecretEnv]?.trim()),
  );
  const readyNames = new Set(existingReady.map(([name]) => name));

  let mode: "add" | "edit" = "add";
  let instanceName = "default";

  if (existingReady.length > 0) {
    prompter.log(ui.note(`已启用实例：${existingReady.map(([name]) => name).join("、")}`));
    const action = await prompter.select({
      title: "飞书配置",
      defaultValue: "keep",
      options: [
        { value: "keep", label: "保持现有配置" },
        { value: "edit", label: "修改现有实例", description: "更新已有机器人的策略或凭据" },
        { value: "add", label: "新增另一个实例", description: "使用新飞书 App ID 接入第二个机器人" },
      ],
    });
    if (action === "keep") return true;
    if (action === "edit") {
      mode = "edit";
      if (existingAll.length === 1) {
        instanceName = existingAll[0]![0];
        prompter.log(ui.note(`正在修改实例：${instanceName}`));
      } else {
        instanceName = await prompter.select({
          title: "选择要修改的实例",
          defaultValue: existingReady[0]![0],
          options: existingAll.map(([name, item]) => {
            const state = readyNames.has(name) ? "已就绪" : item.enabled ? "待配凭据" : "已禁用";
            return {
              value: name,
              label: name,
              description: `${item.domain ?? "feishu"} · ${item.groupMode} · ${state}`,
            };
          }),
        });
      }
    }
  } else {
    const setupFeishu = await prompter.confirm("现在接入飞书机器人？", true);
    if (!setupFeishu) return false;
  }

  prompter.log(ui.note("飞书开放平台需开启「机器人」、选择「长连接接收事件」、订阅 im.message.receive_v1 与 card.action.trigger 并发布"));

  if (mode === "add") {
    const defaultName = readyNames.has("default") ? "" : "default";
    for (;;) {
      const raw = (await prompter.ask("实例名称（小写字母/数字）", defaultName)).trim().toLowerCase();
      try {
        validateFeishuInstanceName(raw);
        if (readyNames.has(raw)) {
          prompter.log(ui.warn(`实例 “${raw}” 已存在且已启用，请输入其他名称（或回到上一步选择「修改现有实例」）`));
          continue;
        }
        instanceName = raw;
        break;
      } catch (error) {
        prompter.log(ui.warn(error instanceof Error ? error.message : String(error)));
      }
    }
  }

  const existingInstance = config.channels.feishu.instances[instanceName];
  const domain = (await prompter.select({
    title: "服务区域",
    defaultValue: existingInstance?.domain ?? "feishu",
    options: [
      { value: "feishu", label: "feishu", description: "飞书（中国大陆）" },
      { value: "lark", label: "lark", description: "Lark（国际版）" },
    ],
  })) as "feishu" | "lark";

  const groupMode = (await prompter.select({
    title: "群聊策略 (groupMode)",
    defaultValue: existingInstance?.groupMode ?? "mention",
    options: [
      { value: "mention", label: "mention", description: "推荐 · 群聊仅 @ 机器人时回复" },
      { value: "disabled", label: "disabled", description: "仅私聊，不响应群消息" },
      { value: "open", label: "open", description: "响应群内全部消息" },
    ],
  })) as "disabled" | "mention" | "open";

  let templateDir = existingInstance?.templateDir;
  if (!templateDir) {
    const usePersonalAssistant = await prompter.confirm(
      "启用内置个人助理模板（人格 Soul、长期记忆与 /soul、/remember 命令）？",
      true,
    );
    if (usePersonalAssistant) {
      const materialized = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET);
      templateDir = materialized.relativeDir;
      for (const [idx, line] of formatMaterializedTemplateLines(materialized, {
        refreshHintCommand: `di channel feishu update ${instanceName} --preset ${PERSONAL_ASSISTANT_PRESET} --refresh-preset`,
      }).entries()) {
        prompter.log(idx === 0 ? ui.ok(line) : ui.note(line.trim()));
      }
    }
  } else if (templateDir === `templates/${PERSONAL_ASSISTANT_PRESET}`) {
    const materialized = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET);
    if (materialized.created.length > 0 || materialized.updated.length > 0 || materialized.customized.length > 0) {
      for (const [idx, line] of formatMaterializedTemplateLines(materialized, {
        refreshHintCommand: `di channel feishu update ${instanceName} --preset ${PERSONAL_ASSISTANT_PRESET} --refresh-preset`,
      }).entries()) {
        prompter.log(idx === 0 ? ui.ok(line) : ui.note(line.trim()));
      }
    }
  }

  const defaults = defaultFeishuEnvNames(instanceName);
  const appIdEnv = existingInstance?.appIdEnv ?? defaults.appIdEnv;
  const appSecretEnv = existingInstance?.appSecretEnv ?? defaults.appSecretEnv;
  const existingAppId = envLoaded.env[appIdEnv]?.trim();
  const existingAppSecret = envLoaded.env[appSecretEnv]?.trim();
  const envFilePath = defaultEnvFilePath(dataDir);

  for (;;) {
    const appId = (await prompter.ask("App ID", mode === "edit" ? existingAppId : undefined)).trim();
    if (!appId) {
      const skip = await prompter.confirm("未输入 App ID，跳过飞书配置？", false);
      if (skip) return existingReady.length > 0;
      continue;
    }

    const conflicts = findFeishuInstancesByAppId(config.channels.feishu.instances, appId, envLoaded.env, {
      domain,
      excludeInstanceId: instanceName,
      enabledOnly: true,
    });
    let disableConflicts: string[] = [];
    if (conflicts.length > 0) {
      prompter.log(ui.warn(`App ID (${appId}) 已被已启用实例 ${conflicts.join("、")} 使用；同一飞书应用不能同时启用多个实例`));
      const resolution = await prompter.select({
        title: "处理方式",
        defaultValue: "replace",
        options: [
          {
            value: "replace",
            label: `停用旧实例（${conflicts.join("、")}）并启用 ${instanceName}`,
            description: "避免同一飞书应用多条长连接互相抢占消息",
          },
          { value: "retry", label: "重新输入其他 App ID" },
          { value: "skip", label: "跳过飞书配置" },
        ],
      });
      if (resolution === "retry") continue;
      if (resolution === "skip") return existingReady.length > 0;
      disableConflicts = conflicts;
    }

    const canKeepSecret = mode === "edit" && Boolean(existingAppSecret);
    const enteredSecret = await prompter.secret("App Secret", canKeepSecret
      ? { allowEmpty: true, hint: "输入不回显，直接回车沿用现有 Secret" }
      : undefined);
    const appSecret = enteredSecret || (canKeepSecret ? existingAppSecret! : "");

    prompter.log(ui.note("正在校验飞书凭据…"));
    const probe: FeishuProbeResult = await probeFeishu({ appId, appSecret, domain });
    if (probe.ok) {
      const botSuffix = probe.botName ? ` · ${probe.botName}` : "";
      prompter.log(ui.ok(`校验通过（${probe.domain}${botSuffix}，${probe.elapsedMs}ms）`));
      if (probe.warning) prompter.log(ui.warn(probe.warning));
    } else {
      prompter.log(ui.err(`校验失败：${probe.error}`));
      const next = await prompter.select({
        title: "下一步",
        defaultValue: "retry",
        options: [
          { value: "retry", label: "重新输入凭据" },
          { value: "save", label: "先保存，稍后排查" },
          { value: "skip", label: "跳过飞书配置" },
        ],
      });
      if (next === "retry") continue;
      if (next === "skip") return existingReady.length > 0;
    }

    for (const conflictId of disableConflicts) {
      await mutateFeishuInstanceConfig(
        { dataDir },
        conflictId,
        (current) => (current ? { ...current, enabled: false } : current),
        env,
      );
    }
    if (disableConflicts.length > 0) {
      prompter.log(ui.ok(`已停用旧实例：${disableConflicts.join("、")}`));
    }

    await mutateFeishuInstanceConfig(
      { dataDir },
      instanceName,
      (current) => {
        const { domain: _prevDomain, ...rest } = current ?? {};
        return {
          ...rest,
          enabled: true,
          groupMode,
          replyInThread: current?.replyInThread ?? true,
          appIdEnv,
          appSecretEnv,
          ...(domain !== "feishu" ? { domain } : {}),
          ...(templateDir ? { templateDir } : {}),
        };
      },
      env,
    );
    await upsertEnvFile(envFilePath, {
      PI_SERVICE_DATA_DIR: dataDir,
      [appIdEnv]: appId,
      [appSecretEnv]: appSecret,
    });
    // 同步刷新当前进程环境变量，确保 Step 4 doctor 实测使用刚录入的最新凭据而非旧环境变量
    process.env[appIdEnv] = appId;
    process.env[appSecretEnv] = appSecret;
    prompter.log(ui.ok(`已保存飞书实例：${instanceName}`));
    return true;
  }
}

export async function runSetupWizard(
  prompter: SetupPrompter,
  options: SetupWizardOptions = {},
  deps: SetupWizardDeps = {},
): Promise<SetupWizardResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const probeFeishu = deps.probeFeishu ?? probeFeishuCredentials;
  const runDoctorFn = deps.runDoctorFn ?? runDoctor;
  const installServiceFn = deps.installServiceFn ?? installService;
  const resolveTargetFn = deps.resolveTargetFn ?? resolveServiceTarget;
  const verifyServiceActiveFn = deps.verifyServiceActiveFn ?? defaultVerifyServiceActive;
  const smokeChatFn = deps.smokeChatFn ?? defaultSmokeChat;

  prompter.log("");
  prompter.log(ui.title("DI 快速配置向导"));
  prompter.log("");

  // Step 1: Isolation mode & service data dir
  prompter.log(ui.step(1, 5, "部署方式"));
  if (options.isolationMode === "os-user" && platform !== "linux") {
    throw new Error(`Linux 系统用户隔离模式 (os-user) 仅支持 Linux，当前系统为 ${platform}。`);
  }
  const savedOrEnvDir = env.PI_SERVICE_DATA_DIR?.trim() || readSavedDefaultDataDir(env);
  const probeConfigDir = options.dataDir ?? savedOrEnvDir;
  let existingIsolationMode: IsolationMode | undefined;
  if (probeConfigDir) {
    try {
      const existingCfg = await loadServiceConfig({ dataDir: probeConfigDir }, env);
      existingIsolationMode = existingCfg.isolation.mode;
    } catch {
      // 尚未初始化或暂不可读时沿用默认推断
    }
  }
  let isolationMode: IsolationMode = options.isolationMode ?? existingIsolationMode ?? "none";
  if (options.isolationMode === undefined && platform === "linux") {
    const isRootUser = typeof process.getuid === "function" && process.getuid() === 0;
    const defaultIso: IsolationMode = existingIsolationMode ?? (isRootUser ? "os-user" : "none");
    isolationMode = (await prompter.select({
      title: "隔离模式 (isolation)",
      defaultValue: defaultIso,
      options: [
        {
          value: "os-user",
          label: "os-user",
          description: isRootUser
            ? "推荐 · 每用户独立 Linux 系统账号与 0700 家目录，隔离全局密钥"
            : "需 root 运行 · 每用户独立 Linux 系统账号与 0700 家目录",
        },
        {
          value: "none",
          label: "none",
          description: "单目录轻量模式，免 root、易打包迁移",
        },
      ],
    })) as IsolationMode;
  }

  const suggestedDir = options.dataDir
    ? options.dataDir
    : (savedOrEnvDir || (isolationMode === "os-user" && platform === "linux" ? "/var/lib/di" : recommendedDefaultDataDir(env)));
  const chosenDir = options.dataDir
    ? suggestedDir
    : (await prompter.ask("服务数据目录", suggestedDir));

  let initResult;
  try {
    initResult = await initializeDataDir(
      {
        dataDir: chosenDir,
        feishu: false,
        feishuInstance: "default",
        groupMode: "mention",
        replyInThread: true,
        domain: "feishu",
        saveDefault: options.saveDefault ?? true,
      },
      env,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `无权限写入数据目录 ${chosenDir}。若启用 os-user 隔离模式或写入系统目录，请使用 sudo di setup；或改选当前用户可写目录（如 ~/.local/share/di）。`,
      );
    }
    throw error;
  }
  const dataDir = initResult.dataDir;
  if (isolationMode === "os-user") {
    await mutateIsolationConfig({ dataDir }, { mode: "os-user" }, env);
  } else if (isolationMode === "none") {
    await mutateIsolationConfig({ dataDir }, { mode: "none" }, env);
  }
  if (
    (options.saveDefault ?? true) &&
    platform === "linux" &&
    typeof process.getuid === "function" &&
    process.getuid() === 0 &&
    !env.DI_CONFIG_DIR
  ) {
    try {
      await saveDefaultDataDir(dataDir, { system: true, env });
    } catch {
      // 忽略系统级默认文件写入失败
    }
  }
  const savedTag = initResult.savedDefaultPath ? "（已设为本机默认）" : "";
  prompter.log(ui.ok(`目录就绪：${dataDir}${savedTag}`));
  prompter.log("");

  // Step 2: Global model & credentials
  prompter.log(ui.step(2, 5, "大模型"));
  await applyEffectiveEnvToProcess({ dataDir });
  let modelConfigured = false;
  let defaultModel: string | undefined;
  const service = new PiService({ dataDir });
  try {
    const status = await service.admin.getModelStatus();
    const hasReadyModel = !status.configError && status.availableModelsCount > 0 && (!status.defaultModel || (status.defaultModelValid && status.defaultModelAuthenticated));
    if (hasReadyModel) {
      modelConfigured = true;
      defaultModel = status.defaultModel;
      prompter.log(ui.note(`已有 ${status.availableModelsCount} 个可用模型${status.defaultModel ? `，默认 ${status.defaultModel}` : ""}`));
    }

    const modelChoice = await prompter.select({
      title: "接入方式",
      defaultValue: hasReadyModel ? "skip" : "builtin",
      options: [
        { value: "builtin", label: "内置 Provider", description: "anthropic / openai / google / deepseek / openrouter" },
        { value: "custom", label: "自定义 Provider", description: "中转网关 / Ollama / vLLM" },
        { value: "skip", label: hasReadyModel ? "保持现有配置" : "暂时跳过" },
      ],
    });

    if (modelChoice === "builtin") {
      defaultModel = await configureBuiltInProvider(prompter, service);
      modelConfigured = Boolean(defaultModel);
    } else if (modelChoice === "custom") {
      defaultModel = await configureCustomProvider(prompter, service);
      modelConfigured = Boolean(defaultModel);
    }
  } finally {
    await service.shutdown();
  }
  prompter.log("");

  // Step 3: Feishu bot
  prompter.log(ui.step(3, 5, "飞书机器人"));
  const feishuConfigured = await configureFeishuStep(prompter, dataDir, probeFeishu, env);
  let hasTemplateEnabled = false;
  if (feishuConfigured) {
    try {
      const cfg = await loadServiceConfig({ dataDir }, env);
      hasTemplateEnabled = Object.values(cfg.channels.feishu.instances).some(
        (inst) => inst.enabled && Boolean(inst.templateDir?.trim()),
      );
    } catch {
      // ignore
    }
  }
  prompter.log("");

  // Step 4: Doctor + optional live model test
  prompter.log(ui.step(4, 5, "连通检查"));
  const report = await runDoctorFn({ dataDir, probe: true, probeFeishu });
  printDoctorSummary(report, prompter.log);
  if (modelConfigured) {
    const runLiveTest = await prompter.confirm("发一条测试消息验证模型回话？", true);
    if (runLiveTest) {
      prompter.log(ui.note("正在请求模型…"));
      const smoke = await smokeChatFn(dataDir);
      if (smoke.ok) {
        prompter.log(ui.ok(`模型回复：${smoke.reply}`));
      } else {
        prompter.log(ui.warn(`模型实测未通过：${smoke.error}`));
        prompter.log(ui.note("配置已保留，可稍后用 di ask --no-session \"你好\" 重试"));
      }
    }
  }
  prompter.log("");

  // Step 5: Background daemon service + real post-start liveness verification
  prompter.log(ui.step(5, 5, "后台服务"));
  let serviceInstalled = false;
  let serviceActive: boolean | undefined;
  const canManageService = !options.skipService && (platform === "linux" || platform === "darwin");
  if (!canManageService) {
    prompter.log(ui.note("已跳过后台服务注册，前台运行请执行：di daemon"));
  } else if (!feishuConfigured) {
    prompter.log(ui.note("尚未配置飞书机器人，跳过后台服务安装"));
  } else {
    if (!report.ok) {
      prompter.log(ui.warn("上一步检查存在未通过项，直接启动可能会失败，建议先修复"));
    }
    const wantService = await prompter.confirm("安装并启动开机自启服务？", report.ok);
    if (wantService) {
      let installedTarget: ServiceTarget | undefined;
      try {
        const target = await resolveTargetFn({
          dataDir,
          scope: isolationMode === "os-user" ? "system" : options.serviceScope,
          osUserIsolation: isolationMode === "os-user",
          platform,
          env,
        });
        const installed = await installServiceFn(target, { start: true });
        serviceInstalled = true;
        installedTarget = installed.target;
      } catch (error) {
        prompter.log(ui.warn(`安装失败：${error instanceof Error ? error.message : String(error)}`));
        if (platform === "linux" && isolationMode !== "os-user" && options.serviceScope !== "user") {
          const fallbackUser = await prompter.confirm("改用免 sudo 的当前用户级服务？", true);
          if (fallbackUser) {
            try {
              const userTarget = await resolveTargetFn({ dataDir, scope: "user", platform, env });
              const installed = await installServiceFn(userTarget, { start: true });
              serviceInstalled = true;
              installedTarget = installed.target;
            } catch (fallbackError) {
              prompter.log(ui.err(`用户级服务安装失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`));
            }
          }
        }
      }

      if (serviceInstalled && installedTarget) {
        prompter.log(ui.note(`正在检查 ${installedTarget.label} 运行状态…`));
        const liveStatus = await verifyServiceActiveFn(installedTarget).catch((error) => ({
          active: false,
          output: error instanceof Error ? error.message : String(error),
        }));
        serviceActive = liveStatus.active;
        if (liveStatus.active) {
          prompter.log(ui.ok(`${installedTarget.label} 已启动并正常运行`));
        } else {
          prompter.log(ui.err(`${installedTarget.label} 启动后未保持运行状态`));
          if (liveStatus.output) prompter.log(liveStatus.output);
          prompter.log(ui.note("排查命令：di service logs -n 50"));
        }
      }
    }
  }

  prompter.log("");
  prompter.log(ui.title(serviceActive === false ? "配置已保存（后台服务需排查）" : "配置完成！"));
  if (feishuConfigured && serviceActive !== false) {
    if (serviceInstalled) {
      const soulSuffix = hasTemplateEnabled ? `；发送 ${ui.accent("/soul")} 可定制人格与记忆` : "";
      prompter.log(`下一步：打开飞书，私聊机器人发送 ${ui.accent("/init <账号名>")}（例如 ${ui.accent("/init alice")}）即可开始对话${soulSuffix}。`);
    } else {
      prompter.log(`下一步：运行 ${ui.accent("di daemon")}（或 ${ui.accent("di service install")}）启动服务后，再打开飞书私聊机器人发送 ${ui.accent("/init <账号名>")}。`);
    }
  }
  prompter.log("");
  prompter.log(ui.dim("常用命令（免输 --data-dir）："));
  if (serviceInstalled) {
    prompter.log(
      platform === "linux"
        ? "  di service status       查看运行状态（或 systemctl status di）"
        : "  di service status       查看运行状态",
    );
    prompter.log("  di service logs -f      查看实时日志");
    prompter.log("  di service reload       增删机器人后热重载");
  } else {
    prompter.log("  di daemon               前台启动守护进程");
    prompter.log("  di service install      安装后台开机自启服务");
  }
  prompter.log("  di channel feishu add   添加更多机器人");
  prompter.log("  di setup                随时重新配置");
  prompter.log("");

  return {
    dataDir,
    isolationMode,
    modelConfigured,
    defaultModel,
    feishuConfigured,
    serviceInstalled,
    ...(serviceActive !== undefined ? { serviceActive } : {}),
    doctorOk: report.ok,
  };
}

export function registerSetupCommand(program: Command): void {
  program
    .command("setup")
    .description("一站式交互部署向导（部署模式、大模型、飞书接入、连通检查与后台服务）")
    .option("--data-dir <path>", "显式指定数据目录")
    .option("--isolation <mode>", "显式指定隔离模式（none|os-user）")
    .option("--no-save-default", "不将该数据目录保存为本机 CLI 默认目录")
    .option("--no-service", "跳过后台服务安装步骤")
    .option("--system", "Linux 上安装为系统级 systemd 服务（默认）")
    .option("--user", "Linux 上安装为当前用户级 systemd 服务")
    .action(async function (this: Command, options: {
      dataDir?: string;
      isolation?: string;
      saveDefault: boolean;
      service: boolean;
      system?: boolean;
      user?: boolean;
    }) {
      if (!stdin.isTTY || !stdout.isTTY) {
        throw new Error(
          "di setup 需要交互终端。自动化脚本请使用 di init / di admin / di channel feishu / di service install 等非交互子命令。",
        );
      }
      if (options.system && options.user) {
        throw new Error("不能同时指定 --system 与 --user。");
      }
      let isolationMode: IsolationMode | undefined;
      if (options.isolation !== undefined) {
        if (options.isolation !== "none" && options.isolation !== "os-user") {
          throw new Error(`无效的隔离模式: ${options.isolation}（支持 none 或 os-user）`);
        }
        isolationMode = options.isolation;
      }
      const globals = this.optsWithGlobals() as { dataDir?: string };
      await runSetupWizard(createTtyPrompter(), {
        dataDir: options.dataDir ?? globals.dataDir,
        isolationMode,
        saveDefault: options.saveDefault,
        skipService: !options.service,
        serviceScope: options.user ? "user" : options.system ? "system" : undefined,
      });
    });
}
