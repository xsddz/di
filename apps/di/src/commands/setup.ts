import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { PiService, type GlobalModelDefinitionInput, type ProviderProtocol } from "@di/core";
import { readSecretFromTty } from "../channels/cli/secret-prompt.js";
import { probeFeishuCredentials, type FeishuProbeResult } from "../channels/feishu/feishu-probe.js";
import {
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
  loadServiceConfig,
  mutateFeishuInstanceConfig,
  mutateIsolationConfig,
  validateFeishuInstanceName,
  type IsolationMode,
} from "../config/service-config.js";
import { installService, resolveServiceTarget, type ServiceScope } from "../service/service-manager.js";
import { runDoctor, type DoctorReport } from "./doctor.js";
import { initializeDataDir } from "./init.js";

export interface SetupPrompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  secret(header: string, options?: { allowEmpty?: boolean }): Promise<string>;
  log(line?: string): void;
}

export interface SetupWizardDeps {
  probeFeishu?: typeof probeFeishuCredentials;
  runDoctorFn?: typeof runDoctor;
  installServiceFn?: typeof installService;
  resolveTargetFn?: typeof resolveServiceTarget;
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
  doctorOk: boolean;
}

const POPULAR_BUILTIN_PROVIDERS = [
  { id: "anthropic", label: "Anthropic (Claude)" },
  { id: "openai", label: "OpenAI (GPT)" },
  { id: "google", label: "Google Gemini" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "openrouter", label: "OpenRouter" },
] as const;

const PROTOCOL_CHOICES: Array<{ key: string; protocol: ProviderProtocol; label: string }> = [
  { key: "1", protocol: "openai-completions", label: "openai-completions（OpenAI 兼容 / 大多数中转 / Ollama / vLLM，推荐）" },
  { key: "2", protocol: "openai-responses", label: "openai-responses（OpenAI Responses 接口）" },
  { key: "3", protocol: "anthropic-messages", label: "anthropic-messages（Anthropic 兼容中转）" },
  { key: "4", protocol: "google-generative-ai", label: "google-generative-ai（Google Gemini 兼容接口）" },
];

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isLikelyPrivateBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".internal")) return true;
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
        const suffix = defaultValue !== undefined && defaultValue !== "" ? ` [${defaultValue}]` : "";
        const answer = (await rl.question(`${question}${suffix}: `)).trim();
        return answer || defaultValue || "";
      } finally {
        rl.close();
      }
    },
    async confirm(question: string, defaultYes = true): Promise<boolean> {
      const hint = defaultYes ? "Y/n" : "y/N";
      const answer = (await this.ask(`${question} (${hint})`)).toLowerCase();
      if (!answer) return defaultYes;
      return answer === "y" || answer === "yes" || answer === "是";
    },
    async secret(header: string, options: { allowEmpty?: boolean } = {}): Promise<string> {
      if (options.allowEmpty) {
        const wantKey = await this.confirm("该接口是否需要填写 API Key？（本地 Ollama/vLLM 无鉴权可选 n）", true);
        if (!wantKey) return "";
      }
      return readSecretFromTty(header);
    },
    log(line = ""): void {
      console.log(line);
    },
  };
}

function printDoctorSummary(report: DoctorReport, log: (line?: string) => void): void {
  const icons: Record<"ok" | "warn" | "error", string> = { ok: "✓", warn: "!", error: "✗" };
  for (const check of report.checks) {
    log(`  [${icons[check.status]}] ${check.name}: ${check.detail}`);
    if (check.hint) log(`      提示：${check.hint}`);
  }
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
      const manual = (await prompter.ask(`请输入 ${providerId} 的默认模型 ID`)).trim();
      if (manual) return manual;
      prompter.log("  模型 ID 不能为空。");
    }
  }
  const preview = models.slice(0, 12);
  prompter.log(`  可用模型（共 ${models.length} 个${models.length > preview.length ? `，展示前 ${preview.length} 个` : ""}）：`);
  preview.forEach((model, idx) => {
    const label = model.name && model.name !== model.id ? `${model.id} (${model.name})` : model.id;
    prompter.log(`    ${idx + 1}. ${label}`);
  });
  const answer = (await prompter.ask("请选择默认模型编号或直接输入模型 ID", "1")).trim();
  const num = Number(answer);
  if (Number.isInteger(num) && num >= 1 && num <= preview.length) {
    return preview[num - 1]!.id;
  }
  return answer || preview[0]!.id;
}

async function configureBuiltInProvider(prompter: SetupPrompter, service: PiService): Promise<string | undefined> {
  prompter.log("  常见内置供应商：");
  POPULAR_BUILTIN_PROVIDERS.forEach((item, idx) => {
    prompter.log(`    ${idx + 1}. ${item.id} — ${item.label}`);
  });
  prompter.log("    6. 其他内置供应商 ID（可用 di admin provider list --all 查看全部）");

  const choice = (await prompter.ask("请选择供应商编号或直接输入 ID", "1")).trim();
  let providerId: string;
  const idx = Number(choice);
  if (Number.isInteger(idx) && idx >= 1 && idx <= POPULAR_BUILTIN_PROVIDERS.length) {
    providerId = POPULAR_BUILTIN_PROVIDERS[idx - 1]!.id;
  } else if (choice === "6") {
    providerId = (await prompter.ask("请输入内置供应商 ID（如 mistral、groq、xai）")).trim().toLowerCase();
  } else {
    providerId = choice.toLowerCase();
  }
  if (!providerId) throw new Error("供应商 ID 不能为空。");

  const known = (await service.config.listKnownProviders()).find((item) => item.id === providerId);
  let needKey = true;
  if (known?.authConfigured) {
    needKey = await prompter.confirm(`供应商 ${providerId} 已有可用凭据，是否更新 API Key？`, false);
  }
  if (needKey) {
    const apiKey = await prompter.secret(
      `请输入 ${providerId} 的 API Key（输入不回显，写入 0600 权限 auth.json）：`,
    );
    const saved = await service.admin.setApiKey(providerId, apiKey);
    prompter.log(`  [✓] 已保存 ${providerId} API Key（可用模型 ${saved.availableModelsCount} 个）`);
  }

  const proxyUrl = (await prompter.ask("是否配置代理 Base URL？（直接回车使用官方地址）", "")).trim();
  if (proxyUrl) {
    await service.admin.setBuiltInOverride(providerId, proxyUrl);
    prompter.log(`  [✓] 已覆盖 ${providerId} Base URL：${proxyUrl}`);
  }

  const runtime = await service.config.createGlobalModelRuntime();
  const providerModels = (await runtime.getAvailable())
    .filter((model) => model.provider === providerId)
    .map((model) => ({ id: model.id, name: model.name }));
  const chosenModelId = await chooseModelFromList(prompter, providerId, providerModels);
  const modelRef = `${providerId}/${chosenModelId}`;
  await service.admin.setDefaultModel(modelRef);
  prompter.log(`  [✓] 已设全局默认模型：${modelRef}`);
  return modelRef;
}

async function configureCustomProvider(prompter: SetupPrompter, service: PiService): Promise<string | undefined> {
  let providerId = "";
  for (;;) {
    const raw = (await prompter.ask("请输入自定义供应商 ID（小写字母/数字/连字符）", "my-proxy")).trim().toLowerCase();
    if (PROVIDER_ID_PATTERN.test(raw)) {
      providerId = raw;
      break;
    }
    prompter.log("  ID 格式无效，只能包含小写字母、数字、点、下划线和连字符，且以字母或数字开头。");
  }

  prompter.log("  选择接口协议：");
  for (const item of PROTOCOL_CHOICES) {
    prompter.log(`    ${item.key}. ${item.label}`);
  }
  const protoAnswer = (await prompter.ask("协议编号或名称", "1")).trim().toLowerCase();
  const matchedProto = PROTOCOL_CHOICES.find((item) => item.key === protoAnswer || item.protocol === protoAnswer);
  const protocol: ProviderProtocol = matchedProto?.protocol ?? "openai-completions";

  let baseUrl = "";
  for (;;) {
    const raw = (await prompter.ask("请输入接口 Base URL（例如 https://api.example.com/v1 或 http://127.0.0.1:11434/v1）")).trim();
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        baseUrl = raw.replace(/\/$/, "");
        break;
      }
    } catch {
      // retry
    }
    prompter.log("  请输入合法的 http:// 或 https:// 地址。");
  }

  const apiKey = await prompter.secret(
    `请输入 ${providerId} 的 API Key（输入不回显，写入 0600 权限 auth.json）：`,
    { allowEmpty: true },
  );
  await service.admin.setApiKey(providerId, apiKey || "local-placeholder");

  let discovered: Array<{ id: string; name?: string }> = [];
  const allowPrivate = isLikelyPrivateBaseUrl(baseUrl);
  try {
    prompter.log("  正在尝试从 /models 自动发现模型列表…");
    discovered = await service.admin.discoverProviderModels({ baseUrl, protocol, providerId, allowPrivate });
    if (discovered.length > 0) {
      prompter.log(`  [✓] 发现 ${discovered.length} 个模型。`);
    }
  } catch (error) {
    prompter.log(`  [!] 自动发现模型未成功（${error instanceof Error ? error.message : String(error)}），转为手动输入。`);
  }

  let models: GlobalModelDefinitionInput[] = [];
  let defaultModelId = "";
  if (discovered.length > 0) {
    const picked = await chooseModelFromList(prompter, providerId, discovered);
    defaultModelId = picked;
    const seen = new Set<string>();
    const combined = [
      ...discovered.slice(0, 30),
      ...(discovered.some((m) => m.id === picked) ? [] : [{ id: picked }]),
    ];
    for (const item of combined) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      models.push({ id: item.id, ...(item.name ? { name: item.name } : {}) });
    }
  } else {
    let rawIds = "";
    for (;;) {
      rawIds = (await prompter.ask("请输入模型 ID（多个用逗号分隔，例如 gpt-4o,claude-sonnet-4-5）")).trim();
      if (rawIds.split(",").map((s) => s.trim()).filter(Boolean).length > 0) break;
      prompter.log("  至少需要填写一个模型 ID。");
    }
    const reasoning = await prompter.confirm("这些模型是否支持推理思考 (reasoning)？", false);
    const vision = await prompter.confirm("这些模型是否支持图片输入 (vision)？", true);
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
  const modelRef = `${providerId}/${defaultModelId}`;
  await service.admin.setDefaultModel(modelRef);
  prompter.log(`  [✓] 已保存自定义供应商 ${providerId} 并设默认模型：${modelRef}`);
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
  const existingReady = Object.entries(config.channels.feishu.instances).filter(
    ([, item]) => item.enabled && Boolean(envLoaded.env[item.appIdEnv]?.trim()) && Boolean(envLoaded.env[item.appSecretEnv]?.trim()),
  );

  if (existingReady.length > 0) {
    prompter.log(`  已检测到 ${existingReady.length} 个就绪的飞书实例：${existingReady.map(([name]) => name).join(", ")}`);
    const keep = await prompter.confirm("是否保留现有飞书机器人配置？", true);
    if (keep) return true;
  } else {
    const setupFeishu = await prompter.confirm("是否现在连接飞书机器人？（也可稍后执行 di channel feishu add）", true);
    if (!setupFeishu) return false;
  }

  let instanceName = "default";
  for (;;) {
    const raw = (await prompter.ask("飞书实例名称", "default")).trim().toLowerCase();
    try {
      validateFeishuInstanceName(raw);
      instanceName = raw;
      break;
    } catch (error) {
      prompter.log(`  ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const domainChoice = (await prompter.ask("服务区域：1. 飞书中国大陆 (feishu)  2. 国际版 Lark (lark)", "1")).trim().toLowerCase();
  const domain: "feishu" | "lark" = domainChoice === "2" || domainChoice === "lark" ? "lark" : "feishu";

  const groupChoice = (await prompter.ask(
    "群聊响应模式：1. mention（群内 @机器人 回复，推荐）  2. disabled（仅私聊）  3. open（群内全部消息）",
    "1",
  )).trim().toLowerCase();
  const groupMode: "disabled" | "mention" | "open" =
    groupChoice === "2" || groupChoice === "disabled"
      ? "disabled"
      : groupChoice === "3" || groupChoice === "open"
        ? "open"
        : "mention";

  prompter.log("");
  prompter.log("  飞书开放平台快速检查清单：");
  prompter.log("    • 已开启「机器人」能力并开通 IM 消息/文件权限");
  prompter.log("    • 事件订阅选择「使用长连接接收事件（WebSocket）」（无需公网域名）");
  prompter.log("    • 已订阅 im.message.receive_v1 与卡片回调 card.action.trigger，且应用已发布");
  prompter.log("");

  const { appIdEnv, appSecretEnv } = defaultFeishuEnvNames(instanceName);
  const envFilePath = defaultEnvFilePath(dataDir);

  for (;;) {
    const appId = (await prompter.ask("请输入飞书 App ID（例如 cli_xxxxxxxxxxxx）")).trim();
    if (!appId) {
      const skip = await prompter.confirm("App ID 为空，是否跳过飞书配置？", false);
      if (skip) return false;
      continue;
    }
    const appSecret = await prompter.secret("请输入飞书 App Secret（输入不回显，写入 0600 权限 daemon.env）：");

    prompter.log("  正在向飞书开放平台校验凭据…");
    const probe: FeishuProbeResult = await probeFeishu({ appId, appSecret, domain });
    if (probe.ok) {
      const botSuffix = probe.botName ? ` · 机器人：${probe.botName}` : "";
      prompter.log(`  [✓] 飞书凭据校验通过 (${probe.domain}${botSuffix}, ${probe.elapsedMs}ms)`);
      if (probe.warning) prompter.log(`      ! ${probe.warning}`);
    } else {
      prompter.log(`  [✗] 飞书凭据校验失败：${probe.error}`);
      const next = (await prompter.ask("  1. 重新输入凭据  2. 仍保存凭据稍后排查  3. 跳过飞书配置", "1")).trim();
      if (next === "1") continue;
      if (next === "3") return false;
    }

    await mutateFeishuInstanceConfig({ dataDir }, instanceName, (current) => ({
      ...(current ?? {}),
      enabled: true,
      groupMode,
      replyInThread: current?.replyInThread ?? true,
      appIdEnv: current?.appIdEnv ?? appIdEnv,
      appSecretEnv: current?.appSecretEnv ?? appSecretEnv,
      ...(domain !== "feishu" ? { domain } : {}),
    }));
    await upsertEnvFile(envFilePath, {
      PI_SERVICE_DATA_DIR: dataDir,
      [appIdEnv]: appId,
      [appSecretEnv]: appSecret,
    });
    prompter.log(`  [✓] 已保存飞书实例 "${instanceName}" 配置与 0600 凭据文件 ${envFilePath}`);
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
  const smokeChatFn = deps.smokeChatFn ?? defaultSmokeChat;

  prompter.log("");
  prompter.log("==========================================");
  prompter.log("  DI 快速部署与配置向导");
  prompter.log("==========================================");
  prompter.log("");

  // Step 1: Data directory & isolation mode
  prompter.log("[1/5] 初始化数据目录与隔离模式");
  let isolationMode: IsolationMode = options.isolationMode ?? "none";
  if (options.isolationMode === undefined && platform === "linux") {
    prompter.log("  请选择运行隔离模式：");
    prompter.log("    1. Linux 系统用户隔离 (os-user) — 每个 DI 用户自动拥有独立 Linux 账号与 0700 家目录，内核级隔离 + 全局 Key 零暴露 [推荐]");
    prompter.log("    2. 单目录轻量模式 (none) — 所有用户数据集中在一个目录，免 root、易打包迁移");
    const isoChoice = (await prompter.ask("请选择隔离模式", "1")).trim().toLowerCase();
    isolationMode = isoChoice === "2" || isoChoice === "none" ? "none" : "os-user";
  }

  const suggestedDir = options.dataDir
    ? options.dataDir
    : (isolationMode === "os-user" && platform === "linux" ? "/var/lib/di" : recommendedDefaultDataDir(env));
  const chosenDir = options.dataDir
    ? suggestedDir
    : (await prompter.ask("数据目录路径（存放服务配置、凭据与用户映射）", suggestedDir));

  const initResult = await initializeDataDir(
    {
      dataDir: chosenDir,
      feishu: true,
      feishuInstance: "default",
      groupMode: "mention",
      replyInThread: true,
      domain: "feishu",
      saveDefault: options.saveDefault ?? true,
    },
    env,
  );
  const dataDir = initResult.dataDir;
  if (isolationMode === "os-user") {
    await mutateIsolationConfig({ dataDir }, { mode: "os-user" }, env);
    prompter.log("  [✓] 已启用 Linux 系统用户隔离模式 (isolation.mode = os-user，默认前缀 di_，家目录 /home)");
  } else if (options.isolationMode === "none") {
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
  prompter.log(`  [✓] 数据目录已就绪：${dataDir}`);
  if (initResult.savedDefaultPath) {
    prompter.log(`  [✓] 已记住本机默认目录（后续执行 di 命令无需再带 --data-dir）`);
  }
  prompter.log("");

  // Step 2: Global model & credentials
  prompter.log("[2/5] 配置全局大模型");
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
      prompter.log(`  当前已有 ${status.availableModelsCount} 个可用模型${status.defaultModel ? `（默认：${status.defaultModel}）` : ""}。`);
    }

    const defaultChoice = hasReadyModel ? "3" : "1";
    prompter.log("  请选择模型接入方式：");
    prompter.log("    1. 内置主流供应商（Anthropic / OpenAI / Google / DeepSeek / OpenRouter 等）");
    prompter.log("    2. 自定义中转 / OpenAI 兼容网关 / 本机 Ollama 或 vLLM");
    prompter.log(`    3. ${hasReadyModel ? "保持现有模型配置，跳过" : "暂时跳过（稍后用 di admin 配置）"}`);
    const modelChoice = (await prompter.ask("请选择", defaultChoice)).trim();

    if (modelChoice === "1") {
      defaultModel = await configureBuiltInProvider(prompter, service);
      modelConfigured = Boolean(defaultModel);
    } else if (modelChoice === "2") {
      defaultModel = await configureCustomProvider(prompter, service);
      modelConfigured = Boolean(defaultModel);
    }
  } finally {
    await service.shutdown();
  }
  prompter.log("");

  // Step 3: Feishu bot
  prompter.log("[3/5] 配置飞书机器人");
  const feishuConfigured = await configureFeishuStep(prompter, dataDir, probeFeishu, env);
  prompter.log("");

  // Step 4: Doctor + optional live model test
  prompter.log("[4/5] 部署自检与连通验证");
  const report = await runDoctorFn({ dataDir, probe: true, probeFeishu });
  printDoctorSummary(report, prompter.log);
  if (modelConfigured) {
    const runLiveTest = await prompter.confirm("是否立即向默认模型发一条测试消息验证真实对话？", true);
    if (runLiveTest) {
      prompter.log("  正在请求模型…");
      const smoke = await smokeChatFn(dataDir);
      if (smoke.ok) {
        prompter.log(`  [✓] 模型响应成功：${smoke.reply}`);
      } else {
        prompter.log(`  [!] 模型实测未通过：${smoke.error}`);
        prompter.log("      （配置已保留，可稍后通过 di ask --no-session \"你好\" 重试）");
      }
    }
  }
  prompter.log("");

  // Step 5: Background daemon service
  prompter.log("[5/5] 后台开机自启服务");
  let serviceInstalled = false;
  const canManageService = !options.skipService && (platform === "linux" || platform === "darwin");
  if (!canManageService) {
    prompter.log("  已跳过系统服务注册；前台运行请执行：di daemon");
  } else if (!feishuConfigured) {
    prompter.log("  尚未配置飞书机器人，跳过后台守护进程安装（后续可随时运行 di service install）。");
  } else {
    const scopeHint = platform === "linux"
      ? (isolationMode === "os-user"
          ? "Linux 系统级 systemd（/etc/systemd/system/di.service，控制面 root 调度、每用户降权至各自 Linux UID）"
          : options.serviceScope === "user"
            ? "Linux 用户级 systemd（~/.config/systemd/user/di.service）"
            : "Linux 系统级 systemd（/etc/systemd/system/di.service，直接可用 systemctl status di）")
      : "macOS LaunchAgent（开机自启）";
    prompter.log(`  将安装为：${scopeHint}`);
    const wantService = await prompter.confirm("是否立即安装后台服务并启动？", true);
    if (wantService) {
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
        prompter.log(`  [✓] 后台服务已安装并启动：${installed.target.label}`);
      } catch (error) {
        prompter.log(`  [!] 安装后台服务失败：${error instanceof Error ? error.message : String(error)}`);
        if (platform === "linux" && isolationMode !== "os-user" && options.serviceScope !== "user") {
          const fallbackUser = await prompter.confirm("是否改用免 sudo 的当前用户级 systemd 服务？", true);
          if (fallbackUser) {
            const userTarget = await resolveTargetFn({ dataDir, scope: "user", platform, env });
            const installed = await installServiceFn(userTarget, { start: true });
            serviceInstalled = true;
            prompter.log(`  [✓] 已安装并启动用户级服务：${installed.target.label}`);
          }
        }
      }
    }
  }

  prompter.log("");
  prompter.log("==========================================");
  prompter.log("  配置完成！");
  prompter.log("==========================================");
  if (feishuConfigured) {
    prompter.log("下一步：打开飞书，私聊你的机器人发送：");
    prompter.log("  /init <你的名字>");
    prompter.log("即可直接开始对话！");
    prompter.log("");
  }
  prompter.log("常用运维命令（无需再带 --data-dir）：");
  if (serviceInstalled) {
    prompter.log("  di service status       查看运行状态（Linux 也支持 systemctl status di）");
    prompter.log("  di service logs -f      实时查看日志");
    prompter.log("  di service reload       增删机器人后增量热重载（不断线）");
  } else {
    prompter.log("  di daemon               前台启动飞书守护进程");
    prompter.log("  di service install      安装后台开机自启服务");
  }
  prompter.log("  di channel feishu add   交互式新增更多角色机器人");
  prompter.log("  di doctor --probe       重新自检");
  prompter.log("  di setup                随时重跑本向导调整配置");
  prompter.log("");

  return {
    dataDir,
    isolationMode,
    modelConfigured,
    defaultModel,
    feishuConfigured,
    serviceInstalled,
    doctorOk: report.ok,
  };
}

export function registerSetupCommand(program: Command): void {
  program
    .command("setup")
    .description("一站式交互部署向导（初始化目录、配置隔离模式、大模型、飞书、自检并安装后台服务）")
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
