/**
 * PiAgentBackend：pi 会话运行时、缓存、模型切换与对话执行。
 *
 * 每用户一组 pi AgentSessionRuntime，可正确执行 new/resume 等会话替换。
 * 普通操作按用户串行；abort 可绕过队列立即中止当前生成，并使尚未开始的旧请求失效。
 */
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  defineTool,
  ModelRuntime,
  resolveModelScopeWithDiagnostics,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  type Api,
  type CompactionResult,
  type CreateAgentSessionRuntimeFactory,
  type Model,
  type SessionEntry,
  type SessionInfo,
  type Usage,
} from "../sdk/pi-sdk.js";
import { Type } from "typebox";
import type { AgentBackend, OpenUserRuntimeInput, UserAgentRuntime } from "../../../ports/agent/agent-backend.js";
import { validateMigrationBundleShape, type AgentDataMigration, type AgentMigrationBundle, type AgentMigrationImportResult, type AgentMigrationPreflight, type MigratedMessage } from "../../../ports/agent/migration.js";
import type { ActiveRuntimeInfo, RuntimeAdministration, RuntimeAbortInfo } from "../../../ports/administration/runtime-administration.js";
import type { ConversationScope } from "../../../ports/platform/types.js";
import { BackendError, backendError } from "../../../ports/agent/backend-error.js";
import { PiUserAgentRuntime } from "./pi-user-agent-runtime.js";
import { createUserHomeFileTools } from "./pi-user-home-tools.js";
import { createPiBrowserTools } from "./pi-browser-tools.js";
import type { BrowserPort } from "../../../ports/browser/browser.js";
import { sealMigrationBundle, verifyMigrationBundle } from "../../../domain/migration/migration-integrity.js";
import type { PiConfigService } from "../config/pi-config-service.js";
import type { FileDeliveryService, FileDeliveryProposal } from "../../../domain/delivery/file-delivery-service.js";
import type { UserSpace } from "../../../domain/userspace/user-space.js";
import { ensureBuiltinDiGuideSkill } from "./di-guide-skill.js";

const IDLE_MS = 30 * 60 * 1000;
const MAX_RESUME_SESSIONS = 100;
const MAX_FORK_POINTS = 100;

type AnyModel = Model<Api>;
import type {
  AbortResult,
  BackendAuthEvent,
  BackendAuthPrompt,
  BackendImageInput,
  ChatProgressMeta,
  ChatReply,
  CompactResultInfo,
  DirectShellResult,
  ContextUsageInfo,
  ExportResultInfo,
  ForkPointInfo,
  ForkResultInfo,
  LoginMethodInfo,
  ModelInfo,
  ModelScopeInfo,
  ResourceCommandInfo,
  SafeSettingKey,
  SafeSettingsInfo,
  SavedSessionInfo,
  SessionStatsInfo,
  SessionStatusInfo,
  SessionUsageBreakdownInfo,
  StoredCredentialInfo,
  ThinkingInfo,
  ThinkingLevel,
  TreeNavigateResultInfo,
  TreePointInfo,
} from "../../../ports/agent/types.js";

interface CacheEntry {
  runtime: AgentSessionRuntime;
  lastAccess: number;
  globalConfigVersion: string;
}

interface RuntimeBinding {
  userId: string;
  scope?: ConversationScope;
  preferredDefaultModel?: string;
  ephemeral?: boolean;
  freshSession?: boolean;
  browserEnabled?: boolean;
}

const ACTIVE_SESSION_POINTER_FILE = ".active-session.json";

interface ActiveSessionPointer {
  file?: string;
  cleared?: boolean;
}

class QueueCancelledError extends BackendError {
  constructor() {
    super("operation.aborted", "请求已由 /abort 取消。");
    this.name = "QueueCancelledError";
  }
}



/** 从消息列表提取最后一条 assistant 消息的文本 */
function entryText(value: unknown): string {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (!Array.isArray(value)) return "";
  return value
    .filter((item): item is { type?: string; text?: string } => typeof item === "object" && item !== null)
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeToolCallArgs(toolName: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const raw = record[key];
    if (typeof raw !== "string") return undefined;
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) return undefined;
    return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
  };
  if (toolName === "bash") return pick("command");
  if (toolName === "grep") return pick("pattern") ?? pick("path");
  if (toolName.startsWith("browser_")) return pick("url") ?? pick("action") ?? pick("filename");
  return pick("path") ?? pick("file") ?? pick("query");
}

function sanitizeErrorMessage(message: string): string {
  return message.replace(/https?:\/\/127\.0\.0\.1:\d+\/p\/[^\s)"']+/gi, "[local-provider-proxy]");
}

function normalizePiError(error: unknown): BackendError {
  if (error instanceof BackendError) return error;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = sanitizeErrorMessage(rawMessage);
  const lower = message.toLowerCase();
  if (lower.includes("nothing to export yet")) {
    return backendError("session.not_found", "当前会话还没有可导出的对话内容，先聊几句后再试。", error);
  }
  if (lower.includes("cannot export in-memory session")) {
    return backendError("session.incompatible", "当前为内存会话，不支持导出 HTML；可发送 `/export exports/session.jsonl` 导出 JSONL。", error);
  }
  if (lower.includes("has not been saved yet") || lower.includes("wait for the first assistant response")) {
    return backendError("session.not_found", "当前会话尚未完成首轮对话，请先完成一次回复后再操作。", error);
  }
  if (lower.includes("already compacted")) {
    return backendError("backend.request_rejected", "当前上下文已经压缩过，暂不需要重复压缩。", error);
  }
  if (lower.includes("nothing to compact")) {
    return backendError("backend.request_rejected", "当前上下文较短，暂不需要压缩。", error);
  }
  if (lower.includes("compaction cancelled")) {
    return backendError("operation.aborted", "上下文压缩已取消。", error);
  }
  if (lower.includes("no model available for summarization")) {
    return backendError("model.not_found", "当前没有可用模型，无法生成分支摘要；可选择「直接切换」。", error);
  }
  if (lower.includes("wait for the current response to finish")) {
    return backendError("operation.busy", "当前正在生成回复，请等待完成后再切换对话节点。", error);
  }
  if (lower.includes("no model selected")) {
    return backendError("model.not_found", "当前没有可用模型，请联系管理员配置全局模型或使用 `/provider` 接入个人供应商。", error);
  }
  if (lower.includes("session file is not a valid") || lower.includes("source session file is empty or invalid") || lower.includes("source session has no header")) {
    return backendError("session.incompatible", "会话文件格式无效，不是有效的 JSONL 会话文件。", error);
  }
  // 先识别网络连接与限流/服务端错误，避免 ECONNABORTED / HTTP2 stream cancel 被误判为用户取消
  if (/\b429\b|rate.?limit|\b(?:http\s*|status\s*)?5\d\d\b|fetch failed|connection error|network|socket|econn(?:aborted|reset|refused)|err_http2_stream_cancel|enotfound|etimedout|timeout|timed out|upstream unavailable|upstream provider request failed|服务不可用|网络/.test(lower)) {
    return backendError("backend.unavailable", message, error);
  }
  if (/\b(?:aborted|cancelled|canceled)\b|操作已取消|请求已由 \/abort 取消|已取消|已中止/.test(lower)) {
    return backendError("operation.aborted", "操作已取消。", error);
  }
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid api key|missing.*api.?key|api key|credential|authentication|oauth|凭据|认证失败|未认证/.test(lower)) {
    return backendError("auth.required", message, error);
  }
  if (/\b404\b/.test(lower) && /model|模型/.test(lower)) return backendError("model.not_found", message, error);
  if (/model (?:not found|does not exist|unsupported)|模型不存在|不支持的模型/.test(lower)) {
    return backendError("model.not_found", message, error);
  }
  if (/session (?:not found|does not exist)|会话不存在/.test(lower)) return backendError("session.not_found", message, error);
  if (/invalid (?:session|jsonl)|incompatible.*(?:session|jsonl)|无效.*(?:会话|jsonl)|会话.*不兼容|导入.*失败/.test(lower)) {
    return backendError("session.incompatible", message, error);
  }
  if (/\b4(?:00|05|06|09|22)\b|bad request|invalid request/.test(lower)) {
    return backendError("backend.request_rejected", message, error);
  }
  if (/already processing|busy|正在处理/.test(lower)) return backendError("operation.busy", "当前用户已有操作正在执行。", error);
  return backendError("backend.unknown", message, error);
}

function extractContentBlockSummary(content: unknown): {
  toolCalls: string[];
  hasImages: boolean;
  hasThinking: boolean;
} {
  if (!Array.isArray(content)) return { toolCalls: [], hasImages: false, hasThinking: false };
  const toolCalls: string[] = [];
  let hasImages = false;
  let hasThinking = false;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as { type?: string; name?: string };
    if (block.type === "toolCall" && typeof block.name === "string" && block.name.trim()) {
      toolCalls.push(block.name.trim());
    } else if (block.type === "image") {
      hasImages = true;
    } else if (block.type === "thinking") {
      hasThinking = true;
    }
  }
  return { toolCalls, hasImages, hasThinking };
}

export function treeEntryLabel(entry: SessionEntry, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim();
  if (entry.type === "message") {
    const message = entry.message as {
      role?: string;
      content?: unknown;
      command?: string;
      excludeFromContext?: boolean;
      toolName?: string;
      customType?: string;
      summary?: string;
    } | undefined;
    const role = message?.role;
    if (role === "bashExecution") {
      const cmd = (message?.command ?? "").replace(/\s+/g, " ").trim();
      const suffix = message?.excludeFromContext ? "（仅展示）" : "";
      return cmd ? `命令：$ ${cmd}${suffix}` : `命令执行${suffix}`;
    }
    if (role === "toolResult") {
      const toolTag = message?.toolName ? `（${message.toolName}）` : "";
      const text = entryText(message?.content);
      return text ? `工具结果${toolTag}：${text}` : `工具完成${toolTag}`;
    }
    if (role === "branchSummary") {
      const summary = (message?.summary ?? "").replace(/\s+/g, " ").trim();
      return summary ? `分支摘要：${summary}` : "分支摘要";
    }
    if (role === "compactionSummary") {
      const summary = (message?.summary ?? "").replace(/\s+/g, " ").trim();
      return summary ? `压缩摘要：${summary}` : "上下文压缩摘要";
    }
    if (role === "custom") {
      const text = entryText(message?.content);
      return text ? `扩展消息：${text}` : `扩展消息（${message?.customType || "custom"}）`;
    }
    const text = entryText(message?.content);
    const blocks = extractContentBlockSummary(message?.content);
    if (role === "user") {
      if (text) return `用户：${text}`;
      if (blocks.hasImages) return "用户：[图片]";
      return "用户消息";
    }
    if (role === "assistant") {
      if (text) return `助手：${text}`;
      if (blocks.toolCalls.length > 0) return `助手调用：${blocks.toolCalls.join("、")}`;
      if (blocks.hasThinking) return "助手思考";
      return "助手回复";
    }
    return text ? `消息：${text}` : "消息记录";
  }
  if (entry.type === "custom_message") {
    const customEntry = entry as { customType?: string; content?: unknown };
    const text = entryText(customEntry.content);
    return text ? `扩展消息：${text}` : `扩展消息（${customEntry.customType || "custom"}）`;
  }
  if (entry.type === "model_change") return `切换模型：${entry.provider}/${entry.modelId}`;
  if (entry.type === "thinking_level_change") return `思考等级：${entry.thinkingLevel}`;
  if (entry.type === "compaction") return "上下文压缩";
  if (entry.type === "branch_summary") return "分支摘要";
  if (entry.type === "context_edit") return "上下文编辑";
  if (entry.type === "usage") return `用量记录：${entry.provider}/${entry.model}`;
  if (entry.type === "session_info") return `会话名称：${String(entry.name ?? "未命名")}`;
  return entry.type;
}

/** 从消息列表提取最后一条 assistant 消息的文本 */
function lastAssistant(messages: unknown[]):
  | { content?: Array<{ type?: string; text?: string }>; stopReason?: string; errorMessage?: string }
  | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as
      | { role?: string; content?: Array<{ type?: string; text?: string }>; stopReason?: string; errorMessage?: string }
      | undefined;
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

export function extractAssistantText(messages: unknown[]): string {
  const message = lastAssistant(messages);
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("")
    .trim();
}

export interface PiAgentBackendOptions {
  sessionMode?: "persistent" | "memory";
  /** 每用户执行中与等待中的普通操作总数上限；abort 不计入。 */
  maxPendingOperationsPerUser?: number;
  /** 可选内置浏览器执行端口；提供时允许按全局默认或会话级覆盖注入 browser_* 工具。 */
  browser?: BrowserPort;
  /** 未显式传 OpenUserRuntimeInput.browserEnabled 时的全局默认开关（默认 false）。 */
  browserDefaultEnabled?: boolean;
}

export class PiAgentBackend implements AgentBackend, RuntimeAdministration, AgentDataMigration {
  readonly id = "pi";
  readonly capabilities;
  private readonly sessionMode: "persistent" | "memory";
  private readonly maxPendingOperationsPerUser: number;
  private readonly browser?: BrowserPort;
  private readonly browserDefaultEnabled: boolean;
  private cache = new Map<string, CacheEntry>();
  private runtimeBindings = new Map<string, RuntimeBinding>();
  private retiredBindings = new Set<string>();
  private userRuntimes = new Map<string, PiUserAgentRuntime>();
  private userQueues = new Map<string, Promise<void>>();
  private queueGenerations = new Map<string, number>();
  private pendingOperationCounts = new Map<string, number>();
  private activeOperations = new Map<string, "chat" | "compact" | "shell" | "tree_summary" | "login">();
  private activeAbortControllers = new Map<string, AbortController>();
  private abortedOperations = new Set<string>();
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(
    private readonly userSpace: UserSpace,
    private readonly configService: PiConfigService,
    private readonly fileDelivery: FileDeliveryService,
    options: PiAgentBackendOptions = {},
  ) {
    this.sessionMode = options.sessionMode ?? "persistent";
    this.maxPendingOperationsPerUser = Math.max(1, options.maxPendingOperationsPerUser ?? 8);
    this.browser = options.browser;
    this.browserDefaultEnabled = Boolean(options.browserDefaultEnabled);
    const persistent = this.sessionMode === "persistent";
    this.capabilities = {
      sessions: {
        persistent,
        newSession: true,
        naming: true,
        statistics: true,
        resume: persistent,
        tree: true,
        fork: persistent,
        import: persistent,
        export: ["html", "jsonl"] as const,
      },
      conversation: {
        streaming: true,
        abort: true,
        compaction: true,
        images: true,
        directShell: true,
        ...(this.browser ? { browser: true } : {}),
      },
      models: { selection: true, persistentDefault: true, thinking: true, scopedModels: true },
      authentication: ["oauth", "device_code", "api_key", "ambient"] as const,
      settings: true,
      resources: { promptTemplates: true, skills: true, extensionCommands: true, reload: true },
    };
  }

  private runtimeKey(userId: string, scope?: ConversationScope): string {
    if (!scope) return userId;
    const digest = createHash("sha256").update(`${scope.kind}\0${scope.id}`).digest("hex").slice(0, 24);
    return `${userId}:${scope.kind}:${digest}`;
  }

  private binding(runtimeKey: string): RuntimeBinding {
    return this.runtimeBindings.get(runtimeKey) ?? { userId: runtimeKey };
  }

  private actualUserId(runtimeKey: string): string {
    return this.binding(runtimeKey).userId;
  }

  private isBrowserEnabledForRuntime(runtimeKey: string): boolean {
    if (!this.browser) return false;
    const binding = this.binding(runtimeKey);
    return binding.browserEnabled ?? this.browserDefaultEnabled;
  }

  async openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime> {
    if (this.closed) throw backendError("backend.unavailable", "Agent Backend 已关闭。");
    const { userId, workspaceDir, agentDir, conversationScope, preferredDefaultModel, ephemeral, freshSession, browserEnabled } = input;
    if (conversationScope && (!conversationScope.id.trim() || conversationScope.id.length > 512)) {
      throw backendError("runtime.invalidated", "Conversation scope ID 必须是 1 到 512 个字符。");
    }
    await this.userSpace.ensureHome(userId);
    if (this.closed) throw backendError("backend.unavailable", "Agent Backend 已关闭。");
    if (workspaceDir !== this.userSpace.workspace(userId) || agentDir !== this.userSpace.agentDir(userId)) {
      throw backendError("runtime.invalidated", "用户 runtime 目录与当前 DI 用户空间不一致。");
    }
    const key = this.runtimeKey(userId, conversationScope);
    this.retiredBindings.delete(key);
    const current = this.userRuntimes.get(key);
    if (current) {
      const existing = this.runtimeBindings.get(key);
      if (existing) {
        if ("preferredDefaultModel" in input) existing.preferredDefaultModel = preferredDefaultModel;
        if (freshSession !== undefined) existing.freshSession = freshSession;
        if ("browserEnabled" in input) existing.browserEnabled = browserEnabled;
      }
      return current;
    }
    this.runtimeBindings.set(key, { userId, scope: conversationScope, preferredDefaultModel, ephemeral, freshSession, browserEnabled });
    const runtime = new PiUserAgentRuntime(this, userId, key, conversationScope);
    this.userRuntimes.set(key, runtime);
    return runtime;
  }

  private retireBinding(runtimeKey: string): void {
    if (this.userQueues.has(runtimeKey) || this.activeOperations.has(runtimeKey)) {
      this.retiredBindings.add(runtimeKey);
    } else {
      this.retiredBindings.delete(runtimeKey);
      this.runtimeBindings.delete(runtimeKey);
    }
  }

  async releaseUserRuntime(runtimeKey: string, runtime: PiUserAgentRuntime): Promise<void> {
    if (this.userRuntimes.get(runtimeKey) === runtime) this.userRuntimes.delete(runtimeKey);
    if (this.activeOperations.has(runtimeKey) || this.userQueues.has(runtimeKey)) {
      await this.abort(runtimeKey);
    }
    await this.invalidate(runtimeKey);
    this.retireBinding(runtimeKey);
  }

  private session(entry: CacheEntry): AgentSession {
    return entry.runtime.session;
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.cache) {
        if (
          now - entry.lastAccess > IDLE_MS &&
          !this.session(entry).isStreaming &&
          !this.activeOperations.has(key) &&
          !this.userQueues.has(key)
        ) {
          this.cache.delete(key);
          this.userRuntimes.get(key)?.invalidateFromBackend();
          this.userRuntimes.delete(key);
          this.retireBinding(key);
          void entry.runtime.dispose();
        }
      }
    }, 60 * 1000);
    this.sweeper.unref?.();
  }

  private parseModelRef(value?: string): { provider: string; id: string } | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) return undefined;
    return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
  }

  private async ensureDefaultModel(
    settingsManager: SettingsManager,
    modelRuntime: ModelRuntime,
    preferredDefaultModel?: string,
  ): Promise<void> {
    const available = await modelRuntime.getAvailable();
    const hasAnyAvailable = available.length > 0;
    const isUsable = (provider: string, id: string): boolean => {
      if (!modelRuntime.getModel(provider, id)) return false;
      return !hasAnyAvailable || modelRuntime.hasConfiguredAuth(provider);
    };

    const savedProvider = settingsManager.getDefaultProvider();
    const savedModel = settingsManager.getDefaultModel();
    if (savedProvider && savedModel && isUsable(savedProvider, savedModel)) {
      return;
    }

    let chosen: { provider: string; id: string } | undefined;
    const preferred = this.parseModelRef(preferredDefaultModel);
    if (preferred && isUsable(preferred.provider, preferred.id)) {
      chosen = preferred;
    }
    if (!chosen) {
      const configured = await this.configService.getGlobalDefaultModel();
      if (configured && isUsable(configured.provider, configured.id)) {
        chosen = configured;
      }
    }
    if (!chosen) {
      const first = available[0];
      if (first) chosen = { provider: first.provider, id: first.id };
    }
    if (!chosen) {
      throw new Error("当前没有可用的模型或凭据。请联系管理员通过 di admin 配置全局模型与 API Key，或使用 /provider 添加并认证个人供应商。");
    }
    settingsManager.setDefaultModelAndProvider(chosen.provider, chosen.id);
    await settingsManager.flush();
  }

  private resolveInitialModel(
    sessionManager: SessionManager,
    settingsManager: SettingsManager,
    modelRuntime: ModelRuntime,
  ): AnyModel {
    const availableSnapshot = modelRuntime.getAvailableSnapshot();
    const hasAnyAvailable = availableSnapshot.length > 0;
    const isUsable = (model: AnyModel | undefined): model is AnyModel =>
      Boolean(model && (!hasAnyAvailable || modelRuntime.hasConfiguredAuth(model.provider)));

    const restored = sessionManager.buildSessionContext().model;
    if (restored) {
      const restoredModel = modelRuntime.getModel(restored.provider, restored.modelId);
      if (isUsable(restoredModel)) return restoredModel;
    }

    const provider = settingsManager.getDefaultProvider();
    const modelId = settingsManager.getDefaultModel();
    const fallback = provider && modelId ? modelRuntime.getModel(provider, modelId) : undefined;
    if (isUsable(fallback)) return fallback;

    const firstAvailable = availableSnapshot[0];
    if (firstAvailable) return firstAvailable;
    if (fallback) return fallback;
    throw new Error(`默认模型不存在: ${provider ?? "(未设置)"}/${modelId ?? "(未设置)"}`);
  }

  private runtimeFactory(runtimeKey: string): CreateAgentSessionRuntimeFactory {
    return async ({ cwd, sessionManager, sessionStartEvent }) => {
      const { userId, preferredDefaultModel } = this.binding(runtimeKey);
      const agentDir = this.userSpace.agentDir(userId);
      const settingsManager = SettingsManager.create(cwd, agentDir);
      const modelRuntime = await this.configService.createModelRuntime(userId);
      await this.ensureDefaultModel(settingsManager, modelRuntime, preferredDefaultModel);
      const builtinSkillsDir = await ensureBuiltinDiGuideSkill(this.userSpace.home(userId)).catch(() => undefined);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        ...(builtinSkillsDir ? { resourceLoaderOptions: { additionalSkillPaths: [builtinSkillsDir] } } : {}),
      });
      const model = this.resolveInitialModel(sessionManager, settingsManager, modelRuntime);
      const enabledModels = settingsManager.getEnabledModels();
      const scopedModels = enabledModels?.length
        ? (await resolveModelScopeWithDiagnostics(enabledModels, modelRuntime)).scopedModels
        : [];
      const configuredDefaultTools = settingsManager.getDefaultTools();
      const excludedHomeToolOverrides = configuredDefaultTools
        ? ["read", "edit", "write"].filter((name) => !configuredDefaultTools.includes(name))
        : [];
      const browserTools =
        this.browser && this.isBrowserEnabledForRuntime(runtimeKey)
          ? createPiBrowserTools({
              browser: this.browser,
              userId,
              scopeKey: runtimeKey,
              supportsVision: () => Boolean(model.input?.includes("image")),
              isImagesBlocked: () => settingsManager.getBlockImages(),
            })
          : [];
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          // 自定义 provider 必须显式传入，避免回退为 unknown/unknown
          model,
          scopedModels,
          // 同名 Home 边界覆盖也遵循 pi settings.defaultTools；未配置时保留 pi 默认工具集合。
          ...(excludedHomeToolOverrides.length ? { excludeTools: excludedHomeToolOverrides } : {}),
          customTools: [
            ...createUserHomeFileTools(this.userSpace.home(userId), cwd),
            ...browserTools,
            defineTool({
            name: "deliver_file",
            label: "Deliver file",
            description: "Prepare one existing workspace file to be sent to the user through the current conversation channel. Use only after the user explicitly asks to receive or send a specific file. The path must be an exact workspace-relative path; do not guess when multiple files may match.",
            promptSnippet: "Prepare a workspace file for explicit user-confirmed delivery",
            promptGuidelines: [
              "Use deliver_file only when the user explicitly asks to receive a specific file.",
              "Pass an exact workspace-relative path. If the target is ambiguous, ask the user which file they mean.",
              "deliver_file creates a confirmation request; it does not send the file immediately.",
            ],
            parameters: Type.Object({
              path: Type.String({ description: "Exact path relative to the current user workspace" }),
            }),
            execute: async (_toolCallId, params) => {
              const result = await this.fileDelivery.executeDeliveryTool(userId, params.path);
              return {
                content: [{ type: "text", text: result.text }],
                details: result.details,
              };
            },
          })],
        })),
        services,
        diagnostics: services.diagnostics,
      };
    };
  }

  private async entryConfigParts(runtimeKey: string): Promise<{ globalVersion: string; promptVersion: string; full: string }> {
    const userId = this.binding(runtimeKey).userId;
    const globalVersion = await this.configService.getGlobalConfigVersion();
    const agentDir = this.userSpace.agentDir(userId);
    const workspaceDir = this.userSpace.workspace(userId);
    const watchedPaths = [
      resolve(agentDir, "APPEND_SYSTEM.md"),
      resolve(agentDir, "AGENTS.md"),
      resolve(agentDir, "SYSTEM.md"),
      resolve(workspaceDir, "AGENTS.md"),
    ];
    const stamps = await Promise.all(
      watchedPaths.map(async (filePath) => {
        try {
          const info = await stat(filePath);
          return `${info.ino}:${info.mtimeMs}:${info.size}`;
        } catch {
          return "missing";
        }
      }),
    );
    const browserFlag = this.isBrowserEnabledForRuntime(runtimeKey) ? "1" : "0";
    const promptVersion = stamps.join("|");
    return { globalVersion, promptVersion, full: `${globalVersion}|b:${browserFlag}|${promptVersion}` };
  }

  private async entryConfigVersion(runtimeKey: string): Promise<string> {
    return (await this.entryConfigParts(runtimeKey)).full;
  }

  private activeSessionPointerPath(runtimeKey: string): string {
    const { userId, scope } = this.binding(runtimeKey);
    return join(this.userSpace.sessionsDir(userId, scope), ACTIVE_SESSION_POINTER_FILE);
  }

  private async readActiveSessionPointer(runtimeKey: string): Promise<ActiveSessionPointer | undefined> {
    try {
      const raw = JSON.parse(await readFile(this.activeSessionPointerPath(runtimeKey), "utf-8")) as unknown;
      if (!raw || typeof raw !== "object") return undefined;
      const obj = raw as { file?: unknown; cleared?: unknown };
      return {
        file: typeof obj.file === "string" && obj.file && !obj.file.includes("/") && !obj.file.includes("\\") ? obj.file : undefined,
        cleared: obj.cleared === true,
      };
    } catch {
      return undefined;
    }
  }

  private async writeActiveSessionPointer(runtimeKey: string, pointer: ActiveSessionPointer): Promise<void> {
    const { ephemeral, freshSession } = this.binding(runtimeKey);
    if (this.sessionMode === "memory" || ephemeral || freshSession) return;
    const pointerPath = this.activeSessionPointerPath(runtimeKey);
    const tmp = `${pointerPath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      const { userId, scope } = this.binding(runtimeKey);
      const sessionsDir = this.userSpace.sessionsDir(userId, scope);
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(tmp, JSON.stringify(pointer), { encoding: "utf-8", mode: 0o600 });
      await rename(tmp, pointerPath);
    } catch {
      await unlink(tmp).catch(() => undefined);
      // 指针写入失败不影响主流程；重启时仍可回退到 pi 原生 SessionManager.continueRecent
    }
  }

  private async rememberActiveSessionFile(runtimeKey: string, sessionFile: string | undefined): Promise<void> {
    if (!sessionFile) return;
    try {
      await access(sessionFile);
      await this.writeActiveSessionPointer(runtimeKey, { file: basename(sessionFile) });
    } catch {
      // 尚未落盘的空会话不覆盖指针
    }
  }

  private async createEntry(runtimeKey: string, resumeSessionFile?: string): Promise<CacheEntry> {
    const { userId, scope, ephemeral, freshSession } = this.binding(runtimeKey);
    const cwd = this.userSpace.workspace(userId);
    const agentDir = this.userSpace.agentDir(userId);
    const sessionsDir = this.userSpace.sessionsDir(userId, scope);
    let sessionManager: SessionManager;
    if (this.sessionMode === "memory" || ephemeral) {
      sessionManager = SessionManager.inMemory(cwd);
    } else if (resumeSessionFile) {
      try {
        await access(resumeSessionFile);
        sessionManager = SessionManager.open(resumeSessionFile, sessionsDir, cwd);
      } catch {
        sessionManager = SessionManager.create(cwd, sessionsDir);
      }
    } else if (freshSession) {
      sessionManager = SessionManager.create(cwd, sessionsDir);
    } else {
      const pointer = await this.readActiveSessionPointer(runtimeKey);
      if (pointer?.cleared) {
        sessionManager = SessionManager.create(cwd, sessionsDir);
      } else if (pointer?.file) {
        const target = join(sessionsDir, pointer.file);
        try {
          await access(target);
          sessionManager = SessionManager.open(target, sessionsDir, cwd);
        } catch {
          sessionManager = SessionManager.continueRecent(cwd, sessionsDir);
        }
      } else {
        // 默认复用 pi 原生 continueRecent 语义：重启/空闲回收/改配置后自动续接该 scope 最近一次会话
        sessionManager = SessionManager.continueRecent(cwd, sessionsDir);
      }
    }
    const globalConfigVersion = await this.entryConfigVersion(runtimeKey);
    const runtime = await createAgentSessionRuntime(this.runtimeFactory(runtimeKey), {
      cwd,
      agentDir,
      sessionManager,
    });
    return { runtime, lastAccess: Date.now(), globalConfigVersion };
  }

  private async getEntry(runtimeKey: string): Promise<CacheEntry> {
    this.startSweeper();
    const cached = this.cache.get(runtimeKey);
    if (cached) {
      const version = await this.entryConfigParts(runtimeKey);
      if (cached.globalConfigVersion === version.full || this.session(cached).isStreaming) {
        cached.lastAccess = Date.now();
        return cached;
      }
      const previousSessionFile = this.session(cached).sessionFile;
      const browserFlag = this.isBrowserEnabledForRuntime(runtimeKey) ? "1" : "0";
      const prevGlobalPrefix = `${version.globalVersion}|b:${browserFlag}|`;
      // 内存/ephemeral 会话下仅提示词文件变更时原地 reload，避免销毁重建丢失内存对话历史
      if (!previousSessionFile && cached.globalConfigVersion.startsWith(prevGlobalPrefix)) {
        await this.session(cached).reload();
        cached.globalConfigVersion = version.full;
        cached.lastAccess = Date.now();
        return cached;
      }
      this.cache.delete(runtimeKey);
      await cached.runtime.dispose();
      const refreshed = await this.createEntry(runtimeKey, previousSessionFile);
      this.cache.set(runtimeKey, refreshed);
      return refreshed;
    }
    await this.userSpace.ensureHome(this.binding(runtimeKey).userId);
    const entry = await this.createEntry(runtimeKey);
    this.cache.set(runtimeKey, entry);
    return entry;
  }

  private enqueueForUser<T>(userId: string, task: (generation: number) => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(backendError("backend.unavailable", "Agent Backend 已关闭。"));
    }
    const actualUserId = this.actualUserId(userId);
    const pending = [...this.pendingOperationCounts].reduce(
      (total, [key, count]) => total + (this.actualUserId(key) === actualUserId ? count : 0),
      0,
    );
    if (pending >= this.maxPendingOperationsPerUser) {
      return Promise.reject(backendError("operation.busy", `当前用户等待中的操作过多（上限 ${this.maxPendingOperationsPerUser}）。`));
    }
    this.pendingOperationCounts.set(userId, (this.pendingOperationCounts.get(userId) ?? 0) + 1);
    const previous = this.userQueues.get(userId) ?? Promise.resolve();
    const generation = this.queueGenerations.get(userId) ?? 0;
    const result = previous.catch(() => undefined).then(async () => {
      if ((this.queueGenerations.get(userId) ?? 0) !== generation) {
        throw new QueueCancelledError();
      }
      try {
        return await task(generation);
      } catch (error) {
        throw normalizePiError(error);
      }
    });
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.userQueues.set(userId, tail);
    void tail.then(() => {
      const remaining = Math.max(0, (this.pendingOperationCounts.get(userId) ?? 1) - 1);
      if (remaining === 0) this.pendingOperationCounts.delete(userId);
      else this.pendingOperationCounts.set(userId, remaining);
      if (this.userQueues.get(userId) === tail) {
        this.userQueues.delete(userId);
        if (this.retiredBindings.delete(userId) && !this.userRuntimes.has(userId)) {
          this.runtimeBindings.delete(userId);
          const staleEntry = this.cache.get(userId);
          if (staleEntry) {
            this.cache.delete(userId);
            void staleEntry.runtime.dispose().catch(() => undefined);
          }
        }
      }
    });
    return result;
  }

  /** 执行一轮对话；同一用户请求自动排队，并可上报正文快照及工具/思考阶段元信息 */
  async chat(
    userId: string,
    text: string,
    onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>,
    images?: BackendImageInput[],
    expandPromptTemplates = false,
  ): Promise<ChatReply> {
    return this.enqueueForUser(userId, async (generation) => {
      this.abortedOperations.delete(userId);
      this.activeOperations.set(userId, "chat");
      let entry: CacheEntry | undefined;
      let progressTail = Promise.resolve();
      let unsubscribe: (() => void) | undefined;
      let fileDelivery: FileDeliveryProposal | undefined;
      let latestText = "";
      try {
        entry = await this.getEntry(userId);
        if ((this.queueGenerations.get(userId) ?? 0) !== generation || this.abortedOperations.delete(userId)) {
          const model = this.session(entry).model;
          return {
            text: "",
            aborted: true,
            generatedAssistant: false,
            model: { provider: model?.provider ?? "unknown", id: model?.id ?? "unknown" },
            context: this.session(entry).getContextUsage(),
          };
        }
        const session = this.session(entry);
        const settings = entry.runtime.services.settingsManager;
        const promptImages = settings.getBlockImages() ? undefined : images;
        const assistantBefore = lastAssistant(session.messages);
        const pushProgress = (snapshot: string, meta?: ChatProgressMeta) => {
          if (!onProgress || !snapshot) return;
          progressTail = progressTail
            .then(() => onProgress(snapshot, meta))
            .catch(() => undefined);
        };
        unsubscribe = session.subscribe((event) => {
          if (event.type === "message_start" && event.message.role === "assistant") {
            latestText = "";
            return;
          }
          if (event.type === "tool_execution_start") {
            const hint = summarizeToolCallArgs(event.toolName, event.args);
            const body = latestText || `正在执行 \`${event.toolName}\`${hint ? `（${hint}）` : ""}…`;
            pushProgress(body, {
              stage: "tool",
              label: `执行 ${event.toolName}`,
            });
            return;
          }
          if (event.type === "tool_execution_end") {
            if (event.toolName === "deliver_file" && !event.isError) {
              const details = event.result?.details as
                | { type?: string; proposal?: FileDeliveryProposal }
                | undefined;
              if (details?.type === "file_delivery_proposal" && details.proposal) {
                fileDelivery = details.proposal;
              }
            }
            pushProgress(latestText || "正在整理回复…", {
              stage: "thinking",
              label: "整理中",
            });
            return;
          }
          if (!onProgress || event.type !== "message_update") return;
          if (event.assistantMessageEvent.type === "thinking_start") {
            pushProgress(latestText || "正在思考…", {
              stage: "thinking",
              label: "思考中",
            });
            return;
          }
          if (event.assistantMessageEvent.type !== "text_delta") return;
          const snapshot = event.assistantMessageEvent.partial.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("")
            .trim();
          if (snapshot) {
            latestText = snapshot;
            pushProgress(snapshot, {
              stage: "responding",
              label: "生成中",
            });
          }
        });
        await session.prompt(text, {
          ...(promptImages?.length ? { images: promptImages } : {}),
          expandPromptTemplates,
        });
        const model = session.model;
        const assistantAfter = lastAssistant(session.messages);
        const explicitlyAborted = this.abortedOperations.delete(userId);
        if (!explicitlyAborted && assistantAfter !== assistantBefore && assistantAfter?.stopReason === "error") {
          throw new Error(assistantAfter.errorMessage || "底层模型返回未知错误。");
        }
        await this.rememberActiveSessionFile(userId, session.sessionFile);
        return {
          text: assistantAfter === assistantBefore ? latestText : extractAssistantText(session.messages),
          aborted: explicitlyAborted || (assistantAfter !== assistantBefore && assistantAfter?.stopReason === "aborted"),
          generatedAssistant: assistantAfter !== assistantBefore,
          model: { provider: model?.provider ?? "unknown", id: model?.id ?? "unknown" },
          context: session.getContextUsage(),
          fileDelivery,
        };
      } catch (error) {
        if (this.abortedOperations.delete(userId)) {
          const session = entry ? this.session(entry) : undefined;
          const model = session?.model;
          return {
            text: latestText,
            aborted: true,
            generatedAssistant: Boolean(latestText),
            model: { provider: model?.provider ?? "unknown", id: model?.id ?? "unknown" },
            context: session?.getContextUsage(),
            fileDelivery,
          };
        }
        throw error;
      } finally {
        unsubscribe?.();
        await progressTail;
        if (entry) entry.lastAccess = Date.now();
        this.abortedOperations.delete(userId);
        if (this.activeOperations.get(userId) === "chat") this.activeOperations.delete(userId);
      }
    });
  }

  /** 执行 pi 原生 !/!! Shell 语义；命令结果由 AgentSession 记录到当前 Scope Session。 */
  async executeShell(
    userId: string,
    command: string,
    excludeFromContext: boolean,
    onProgress?: (text: string) => Promise<void>,
  ): Promise<DirectShellResult> {
    return this.enqueueForUser(userId, async (generation) => {
      this.abortedOperations.delete(userId);
      this.activeOperations.set(userId, "shell");
      let entry: CacheEntry | undefined;
      let progressTail = Promise.resolve();
      try {
        entry = await this.getEntry(userId);
        if ((this.queueGenerations.get(userId) ?? 0) !== generation || this.abortedOperations.delete(userId)) {
          return {
            command,
            output: "",
            exitCode: undefined,
            cancelled: true,
            truncated: false,
            excludeFromContext,
          };
        }
        const session = this.session(entry);
        const result = await session.executeBash(command, onProgress
          ? (chunk) => {
              progressTail = progressTail.then(() => onProgress(chunk)).catch(() => undefined);
            }
          : undefined, { excludeFromContext });
        await progressTail;
        await this.rememberActiveSessionFile(userId, session.sessionFile);
        return {
          command,
          output: result.output,
          exitCode: result.exitCode,
          cancelled: result.cancelled,
          truncated: result.truncated,
          excludeFromContext,
        };
      } finally {
        await progressTail;
        if (entry) entry.lastAccess = Date.now();
        this.abortedOperations.delete(userId);
        if (this.activeOperations.get(userId) === "shell") this.activeOperations.delete(userId);
      }
    });
  }

  /** 立即中止活跃生成、压缩、直接 Shell、分支摘要或登录，并取消尚未开始的旧队列任务。 */
  async abort(userId: string): Promise<AbortResult> {
    const operation = this.activeOperations.get(userId);
    const pending = this.pendingOperationCounts.get(userId) ?? 0;
    const hadQueued = pending > (operation !== undefined ? 1 : 0);
    this.queueGenerations.set(userId, (this.queueGenerations.get(userId) ?? 0) + 1);

    const entry = this.cache.get(userId);
    const session = entry ? this.session(entry) : undefined;
    if (operation !== undefined) {
      this.abortedOperations.add(userId);
    }
    if (operation === "chat") await session?.abort();
    if (operation === "compact") session?.abortCompaction();
    if (operation === "shell") session?.abortBash();
    if (operation === "tree_summary") session?.abortBranchSummary();
    if (operation === "login") this.activeAbortControllers.get(userId)?.abort();
    return {
      aborted: operation !== undefined,
      clearedQueuedRequests: hadQueued,
    };
  }

  /** 使用当前模型手动压缩上下文 */
  async compact(userId: string, instructions?: string): Promise<CompactResultInfo> {
    return this.enqueueForUser(userId, async (generation) => {
      this.abortedOperations.delete(userId);
      this.activeOperations.set(userId, "compact");
      let entry: CacheEntry | undefined;
      try {
        entry = await this.getEntry(userId);
        if ((this.queueGenerations.get(userId) ?? 0) !== generation || this.abortedOperations.delete(userId)) {
          throw backendError("operation.aborted", "上下文压缩已取消。");
        }
        const session = this.session(entry);
        if (session.messages.length === 0) throw new Error("当前会话没有可压缩的上下文。");
        if (!session.model) throw backendError("model.not_found", "当前没有可用模型，无法压缩上下文。");
        let result: CompactionResult;
        try {
          result = await session.compact(instructions || undefined);
        } catch (error) {
          if (error instanceof Error && error.message.includes("Nothing to compact")) {
            throw new Error("当前上下文较短，暂不需要压缩。");
          }
          if (error instanceof Error && error.message.includes("Already compacted")) {
            throw new Error("当前上下文已经压缩过，暂不需要重复压缩。");
          }
          if (error instanceof Error && error.message.includes("Compaction cancelled")) {
            throw backendError("operation.aborted", "上下文压缩已取消。");
          }
          throw error;
        }
        const model = session.model;
        if (!model) throw new Error("当前会话没有可用模型");
        return {
          tokensBefore: result.tokensBefore,
          estimatedTokensAfter: result.estimatedTokensAfter,
          context: session.getContextUsage(),
          model: { provider: model.provider, id: model.id, name: model.name, current: true },
        };
      } finally {
        if (entry) entry.lastAccess = Date.now();
        this.abortedOperations.delete(userId);
        if (this.activeOperations.get(userId) === "compact") this.activeOperations.delete(userId);
      }
    });
  }

  /** 查看当前模型的实际思考能力和等级 */
  async getThinking(userId: string): Promise<ThinkingInfo> {
    return this.enqueueForUser(userId, async () => {
      const session = this.session(await this.getEntry(userId));
      const model = session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      return {
        current: session.thinkingLevel,
        available: session.getAvailableThinkingLevels(),
        supported: session.supportsThinking(),
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
      };
    });
  }

  /** 按 pi /thinking 原生语义切换等级；persist=true 等价于选择器的保存默认值操作。 */
  async setThinking(userId: string, level: ThinkingLevel, persist = false): Promise<ThinkingInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const model = session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      const available = session.getAvailableThinkingLevels();
      if (!available.includes(level)) {
        throw new Error(`当前模型不支持思考等级 ${level}。可用等级：${available.join(", ") || "无"}`);
      }
      session.setThinkingLevel(level, { persist });
      if (persist) await entry.runtime.services.settingsManager.flush();
      entry.lastAccess = Date.now();
      return {
        current: session.thinkingLevel,
        available: session.getAvailableThinkingLevels(),
        supported: session.supportsThinking(),
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
      };
    });
  }

  /** 当前用户 pi runtime 已加载、可由聊天渠道调用的 slash commands。 */
  async listResourceCommands(userId: string): Promise<ResourceCommandInfo[]> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const commands: ResourceCommandInfo[] = session.promptTemplates.map((template) => ({
        name: template.name,
        description: template.description,
        kind: "prompt",
      }));
      commands.push(...entry.runtime.session.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        description: command.description,
        kind: "extension" as const,
      })));
      if (entry.runtime.services.settingsManager.getEnableSkillCommands()) {
        commands.push(...entry.runtime.services.resourceLoader.getSkills().skills.map((skill) => ({
          name: `skill:${skill.name}`,
          description: skill.description,
          kind: "skill" as const,
        })));
      }
      return commands;
    });
  }

  async hasResourceCommand(userId: string, name: string): Promise<boolean> {
    const normalized = name.toLowerCase();
    return (await this.listResourceCommands(userId)).some((command) => command.name.toLowerCase() === normalized);
  }

  private readSafeSettings(entry: CacheEntry): SafeSettingsInfo {
    const session = this.session(entry);
    const settings = entry.runtime.services.settingsManager;
    return {
      autoCompact: session.autoCompactionEnabled,
      autoRetry: settings.getRetryEnabled(),
      blockImages: settings.getBlockImages(),
      enableSkillCommands: settings.getEnableSkillCommands(),
    };
  }

  /** 聊天服务安全白名单设置；值全部来自 pi SettingsManager/AgentSession。 */
  async getSafeSettings(userId: string): Promise<SafeSettingsInfo> {
    return this.enqueueForUser(userId, async () => this.readSafeSettings(await this.getEntry(userId)));
  }

  /** 直接调用 pi setter，并 flush 用户 settings.json。 */
  async setSafeSetting(userId: string, key: SafeSettingKey, enabled: boolean): Promise<SafeSettingsInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const settings = entry.runtime.services.settingsManager;
      if (key === "autoCompact") session.setAutoCompactionEnabled(enabled);
      else if (key === "autoRetry") {
        settings.setRetryEnabled(enabled);
        session.setAutoRetryEnabled(enabled);
      } else if (key === "blockImages") settings.setBlockImages(enabled);
      else settings.setEnableSkillCommands(enabled);
      await settings.flush();
      entry.lastAccess = Date.now();
      return this.readSafeSettings(entry);
    });
  }

  private async readModelScope(entry: CacheEntry): Promise<ModelScopeInfo> {
    const session = this.session(entry);
    const { modelRuntime, settingsManager } = entry.runtime.services;
    const models = [...modelRuntime.getAvailableSnapshot()];
    const configuredPatterns = settingsManager.getEnabledModels();
    const resolved = configuredPatterns?.length
      ? await resolveModelScopeWithDiagnostics(configuredPatterns, modelRuntime)
      : { scopedModels: [], diagnostics: [] };
    const activeIds = session.scopedModels.length > 0
      ? new Set(session.scopedModels.map((item) => `${item.model.provider}/${item.model.id}`))
      : undefined;
    return {
      models: models.map((model) => ({
        provider: model.provider,
        id: model.id,
        name: model.name,
        current: model.provider === session.model?.provider && model.id === session.model?.id,
        enabled: activeIds ? activeIds.has(`${model.provider}/${model.id}`) : true,
      })),
      allEnabled: !activeIds,
      configuredPatterns: configuredPatterns ? [...configuredPatterns] : undefined,
      diagnostics: resolved.diagnostics.map((item) => item.message),
    };
  }

  /** 返回 pi enabledModels 与当前 session scopedModels 的统一状态。 */
  async getModelScope(userId: string): Promise<ModelScopeInfo> {
    return this.enqueueForUser(userId, async () => this.readModelScope(await this.getEntry(userId)));
  }

  /** 等价于 pi scoped-models 选择器 onChange：立即更新当前 session，不持久化。 */
  async toggleScopedModel(userId: string, provider: string, modelId: string): Promise<ModelScopeInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const allModels = [...entry.runtime.services.modelRuntime.getAvailableSnapshot()];
      const target = allModels.find((model) => model.provider === provider && model.id === modelId);
      if (!target) throw backendError("model.not_found", `模型不存在或当前不可用：${provider}/${modelId}`);
      const enabledIds = new Set(
        session.scopedModels.length > 0
          ? session.scopedModels.map((item) => `${item.model.provider}/${item.model.id}`)
          : allModels.map((model) => `${model.provider}/${model.id}`),
      );
      const targetId = `${provider}/${modelId}`;
      if (enabledIds.has(targetId)) {
        if (enabledIds.size === 1) throw new Error("至少需要保留一个模型；如需恢复全部模型，请使用重置。");
        enabledIds.delete(targetId);
      } else {
        enabledIds.add(targetId);
      }
      if (enabledIds.size === allModels.length) {
        session.setScopedModels([]);
      } else {
        const patterns = [...enabledIds];
        const resolved = await resolveModelScopeWithDiagnostics(patterns, entry.runtime.services.modelRuntime);
        session.setScopedModels(resolved.scopedModels.map((item) => ({
          model: item.model,
          thinkingLevel: item.thinkingLevel,
        })));
      }
      entry.lastAccess = Date.now();
      return this.readModelScope(entry);
    });
  }

  /** 批量设置当前模型作用域并按需持久化；用于原生多选控件一次性保存。 */
  async setModelScope(userId: string, modelRefs: string[], persist: boolean): Promise<ModelScopeInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const { modelRuntime, settingsManager } = entry.runtime.services;
      const allModels = [...modelRuntime.getAvailableSnapshot()];
      const validIds = new Set(allModels.map((model) => `${model.provider}/${model.id}`));
      const selected = [...new Set(modelRefs.map((ref) => ref.trim()).filter((ref) => validIds.has(ref)))];
      if (selected.length === 0) {
        throw new Error("至少需要保留一个模型；如需恢复全部模型，请点击「恢复全部」。");
      }
      if (selected.length === allModels.length) {
        session.setScopedModels([]);
        if (persist) {
          settingsManager.setEnabledModels(undefined);
          await settingsManager.flush();
        }
      } else {
        const resolved = await resolveModelScopeWithDiagnostics(selected, modelRuntime);
        session.setScopedModels(resolved.scopedModels.map((item) => ({
          model: item.model,
          thinkingLevel: item.thinkingLevel,
        })));
        if (persist) {
          const patterns = resolved.scopedModels.map((item) =>
            `${item.model.provider}/${item.model.id}${item.thinkingLevel ? `:${item.thinkingLevel}` : ""}`,
          );
          settingsManager.setEnabledModels(patterns);
          await settingsManager.flush();
        }
      }
      entry.lastAccess = Date.now();
      return this.readModelScope(entry);
    });
  }

  /** 等价于 pi scoped-models 选择器 onPersist。 */
  async saveModelScope(userId: string): Promise<ModelScopeInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const patterns = session.scopedModels.length > 0
        ? session.scopedModels.map((item) => `${item.model.provider}/${item.model.id}${item.thinkingLevel ? `:${item.thinkingLevel}` : ""}`)
        : undefined;
      entry.runtime.services.settingsManager.setEnabledModels(patterns);
      await entry.runtime.services.settingsManager.flush();
      entry.lastAccess = Date.now();
      return this.readModelScope(entry);
    });
  }

  /** 全部启用并按 pi 语义清除 enabledModels。 */
  async resetModelScope(userId: string, persist: boolean): Promise<ModelScopeInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      this.session(entry).setScopedModels([]);
      if (persist) {
        entry.runtime.services.settingsManager.setEnabledModels(undefined);
        await entry.runtime.services.settingsManager.flush();
      }
      entry.lastAccess = Date.now();
      return this.readModelScope(entry);
    });
  }

  /** 返回 pi 当前会话 scope 内的模型；未设置 scope 时返回全部可用模型 */
  async listModels(userId: string): Promise<ModelInfo[]> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const current = session.model;
      const available = session.scopedModels.length > 0
        ? session.scopedModels.map((item) => item.model)
        : await entry.runtime.services.modelRuntime.getAvailable();
      return available.map((model) => ({
        provider: model.provider,
        id: model.id,
        name: model.name,
        current: model.provider === current?.provider && model.id === current?.id,
      }));
    });
  }

  /** 按 pi /model 原生语义切换模型；persist=true 等价于选择器的保存默认值操作。 */
  async switchModel(userId: string, provider: string, modelId: string, persist = false): Promise<ModelInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const { modelRuntime } = entry.runtime.services;
      const model = modelRuntime.getModel(provider, modelId);
      if (!model) throw backendError("model.not_found", `模型不存在: ${provider}/${modelId}`);
      const scoped = this.session(entry).scopedModels;
      if (
        scoped.length > 0 &&
        !scoped.some((item) => item.model.provider === model.provider && item.model.id === model.id)
      ) {
        throw backendError("model.out_of_scope", `模型不在当前会话允许的模型范围内: ${provider}/${modelId}`);
      }
      const hasAuth =
        modelRuntime.hasConfiguredAuth(provider) || (await modelRuntime.checkAuth(provider)) !== undefined;
      if (!hasAuth) throw backendError("auth.required", `模型 ${provider}/${modelId} 没有可用凭据`);

      await this.session(entry).setModel(model, { persist });
      if (persist) await entry.runtime.services.settingsManager.flush();
      entry.lastAccess = Date.now();
      return { provider, id: modelId, name: model.name, current: true };
    });
  }

  /** 列出 pi ModelRuntime 实际注册的登录方式。 */
  async listLoginMethods(userId: string): Promise<LoginMethodInfo[]> {
    return this.enqueueForUser(userId, async () => {
      await this.userSpace.ensureHome(this.actualUserId(userId));
      const runtime = await this.configService.createModelRuntime(this.actualUserId(userId));
      const methods: LoginMethodInfo[] = [];
      for (const provider of runtime.getProviders()) {
        const status = runtime.getProviderAuthStatus(provider.id).configured;
        if (provider.auth.oauth) {
          methods.push({
            providerId: provider.id,
            providerName: provider.name,
            type: "oauth",
            configured: status,
            interactive: true,
          });
        }
        if (provider.auth.apiKey) {
          methods.push({
            providerId: provider.id,
            providerName: provider.name,
            type: "api_key",
            configured: status,
            interactive: Boolean(provider.auth.apiKey.login),
          });
        }
      }
      return methods.sort((a, b) => a.providerName.localeCompare(b.providerName));
    });
  }

  /** 直接复用 pi ModelRuntime.login()；所有 prompt 都必须经请求级安全控制面处理。 */
  async login(
    userId: string,
    providerId: string,
    type: "api_key" | "oauth",
    prompt: (request: BackendAuthPrompt) => Promise<string>,
    notify: (event: BackendAuthEvent) => Promise<void>,
  ): Promise<LoginMethodInfo> {
    return this.enqueueForUser(userId, async (generation) => {
      await this.userSpace.ensureHome(this.actualUserId(userId));
      const runtime = await this.configService.createModelRuntime(this.actualUserId(userId));
      if ((this.queueGenerations.get(userId) ?? 0) !== generation || this.abortedOperations.delete(userId)) {
        throw backendError("operation.aborted", "已取消认证。");
      }
      const provider = runtime.getProvider(providerId);
      if (!provider) throw backendError("model.not_found", `供应商不存在：${providerId}`);
      const supported = type === "oauth" ? provider.auth.oauth : provider.auth.apiKey?.login;
      if (!supported) throw backendError("capability.unsupported", `供应商 ${providerId} 不支持可交互的 ${type === "oauth" ? "OAuth" : "API Key"} 登录。`);
      const controller = new AbortController();
      const loginSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60 * 1000)]);
      this.abortedOperations.delete(userId);
      this.activeOperations.set(userId, "login");
      this.activeAbortControllers.set(userId, controller);
      try {
        await runtime.login(providerId, type, {
          signal: loginSignal,
          prompt,
          notify: (event) => {
            void notify(event).catch((error) => {
              console.warn(`[auth] 无法展示 ${providerId} 登录进度:`, error);
            });
          },
        });
      } finally {
        if (this.activeAbortControllers.get(userId) === controller) this.activeAbortControllers.delete(userId);
        this.abortedOperations.delete(userId);
        if (this.activeOperations.get(userId) === "login") this.activeOperations.delete(userId);
      }
      await runtime.refresh({ providers: [providerId], signal: AbortSignal.timeout(15_000) });
      await this.invalidateUserCaches(this.actualUserId(userId));
      return {
        providerId,
        providerName: provider.name,
        type,
        configured: true,
        interactive: true,
      };
    });
  }

  /** 列出 pi login 保存的用户凭据；环境变量和 models.json 内配置不会出现在这里。 */
  async listStoredCredentials(userId: string): Promise<StoredCredentialInfo[]> {
    return this.enqueueForUser(userId, async () => {
      await this.userSpace.ensureHome(this.actualUserId(userId));
      const runtime = await this.configService.createModelRuntime(this.actualUserId(userId));
      const credentials = await runtime.listCredentials({ signal: AbortSignal.timeout(15_000) });
      return credentials.map((item) => ({
        providerId: item.providerId,
        providerName: runtime.getProvider(item.providerId)?.name ?? item.providerId,
        type: item.type,
      }));
    });
  }

  /** 直接复用 pi ModelRuntime.logout() 删除用户存储凭据。 */
  async logout(userId: string, providerId: string): Promise<StoredCredentialInfo> {
    return this.enqueueForUser(userId, async () => {
      await this.userSpace.ensureHome(this.actualUserId(userId));
      const runtime = await this.configService.createModelRuntime(this.actualUserId(userId));
      const credentials = await runtime.listCredentials({ signal: AbortSignal.timeout(15_000) });
      const credential = credentials.find((item) => item.providerId === providerId);
      if (!credential) throw backendError("auth.required", `没有已保存的供应商用户凭据：${providerId}`);
      const result: StoredCredentialInfo = {
        providerId,
        providerName: runtime.getProvider(providerId)?.name ?? providerId,
        type: credential.type,
      };
      await runtime.logout(providerId, { signal: AbortSignal.timeout(15_000) });
      await this.invalidateUserCaches(this.actualUserId(userId));
      return result;
    });
  }

  async getCurrentModel(userId: string): Promise<ModelInfo> {
    return this.enqueueForUser(userId, async () => {
      const model = this.session(await this.getEntry(userId)).model;
      if (!model) throw new Error("当前会话没有可用模型");
      return { provider: model.provider, id: model.id, name: model.name, current: true };
    });
  }

  async getSessionStats(userId: string): Promise<SessionStatsInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const stats = session.getSessionStats();
      const entries = entry.runtime.session.sessionManager.getEntries() as SessionEntry[];
      return {
        ...stats,
        sessionName: session.sessionName,
        usageBreakdown: this.projectUsageBreakdown(entries),
        cacheWaste: this.projectCacheWaste(entries, entry.runtime.services.modelRuntime),
      };
    });
  }

  /** pi /session 的 provider/model 费用拆分口径；公开 API 未导出其内部 formatter。 */
  private projectUsageBreakdown(entries: SessionEntry[]): SessionUsageBreakdownInfo[] {
    const totals = new Map<string, { cost: number; tokens: number }>();
    for (const entry of entries) {
      let key: string | undefined;
      let usage: Usage | undefined;
      if (entry.type === "message" && entry.message.role === "assistant") {
        key = `${entry.message.provider}/${entry.message.responseModel ?? entry.message.model}`;
        usage = entry.message.usage;
      } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
        key = "工具/摘要";
        usage = entry.message.usage;
      } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
        key = "工具/摘要";
        usage = entry.usage;
      } else if (entry.type === "usage") {
        key = `${entry.provider}/${entry.model}`;
        usage = entry.usage;
      }
      if (!key || !usage) continue;
      const current = totals.get(key) ?? { cost: 0, tokens: 0 };
      current.cost += usage.cost.total;
      current.tokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      totals.set(key, current);
    }
    return [...totals.entries()]
      .map(([key, value]) => ({ key, ...value }))
      .filter((item) => item.cost > 0 || item.tokens > 0)
      .sort((a, b) => b.cost - a.cost);
  }

  /** pi 1.10.0 cache re-billed 口径投影：摘要/压缩后重置，忽略 <=1024 token 噪声。 */
  private projectCacheWaste(entries: SessionEntry[], models: ModelRuntime): NonNullable<SessionStatsInfo["cacheWaste"]> {
    let previous: { promptTokens: number; modelKey: string; timestamp: number; reportedCache: boolean } | undefined;
    const totals = { missedTokens: 0, missedCost: 0, missCount: 0 };
    for (const entry of entries) {
      if (entry.type === "compaction" || entry.type === "branch_summary") {
        previous = undefined;
        continue;
      }
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      const message = entry.message;
      const usage = message.usage;
      if (!usage) continue;
      const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      if (previous && promptTokens > 0 && (usage.cacheRead + usage.cacheWrite > 0 || previous.reportedCache)) {
        const missedTokens = Math.min(previous.promptTokens, promptTokens) - usage.cacheRead;
        if (missedTokens > 1024) {
          const paidTokens = usage.input + usage.cacheWrite;
          const paidPerToken = paidTokens > 0
            ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens
            : 0;
          const readPerToken = usage.cacheRead > 0
            ? usage.cost.cacheRead / usage.cacheRead
            : (models.getModel(message.provider, message.model)?.cost.cacheRead ?? 0) / 1_000_000;
          totals.missedTokens += missedTokens;
          totals.missedCost += missedTokens * Math.max(0, paidPerToken - readPerToken);
          totals.missCount += 1;
        }
      }
      if (promptTokens > 0) {
        previous = {
          promptTokens,
          modelKey: `${message.provider}/${message.model}`,
          timestamp: message.timestamp,
          reportedCache: (previous?.reportedCache ?? false) || usage.cacheRead + usage.cacheWrite > 0,
        };
      }
    }
    return totals;
  }

  async getSessionStatus(userId: string): Promise<SessionStatusInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const model = session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      return {
        id: session.sessionId,
        file: session.sessionFile,
        name: session.sessionName,
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
        context: session.getContextUsage(),
      };
    });
  }

  /** 列出当前用户工作区的历史会话，最近修改优先 */
  async listSessions(userId: string): Promise<SavedSessionInfo[]> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const currentPath = this.session(entry).sessionFile;
      const sessions: SessionInfo[] = await SessionManager.list(
        this.userSpace.workspace(this.actualUserId(userId)),
        this.userSpace.sessionsDir(this.actualUserId(userId), this.binding(userId).scope),
      );
      return sessions
        .sort((a, b) => b.modified.getTime() - a.modified.getTime())
        .slice(0, MAX_RESUME_SESSIONS)
        .map((session) => ({
          id: session.id,
          path: session.path,
          name: session.name,
          firstMessage: session.firstMessage,
          messageCount: session.messageCount,
          created: session.created,
          modified: session.modified,
          current: session.path === currentPath,
        }));
    });
  }

  /** 查看当前会话名称 */
  async getSessionName(userId: string): Promise<string | undefined> {
    return this.enqueueForUser(userId, async () =>
      this.session(await this.getEntry(userId)).sessionName,
    );
  }

  /** 按 pi /name 语义设置当前会话名称 */
  async setSessionName(userId: string, name: string): Promise<string> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      session.setSessionName(name);
      entry.lastAccess = Date.now();
      return session.sessionName ?? name;
    });
  }

  /** 返回 pi 可用于 /fork 的历史用户消息 */
  async listForkPoints(userId: string): Promise<ForkPointInfo[]> {
    return this.enqueueForUser(userId, async () => {
      const session = this.session(await this.getEntry(userId));
      return session.getUserMessagesForForking().slice(-MAX_FORK_POINTS);
    });
  }

  /** 从指定用户消息之前创建独立会话，与 pi /fork 核心语义一致 */
  async forkSession(userId: string, entryId: string): Promise<ForkResultInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const currentSession = this.session(entry);
      const point = currentSession
        .getUserMessagesForForking()
        .find((item) => item.entryId === entryId);
      if (!point) throw backendError("session.not_found", "分叉位置不存在或不属于当前会话。");
      if (currentSession.sessionFile) {
        try {
          await access(currentSession.sessionFile);
        } catch {
          throw backendError("session.not_found", "当前会话尚未完成首轮对话，请先完成一次回复后再分叉。");
        }
      }

      let result;
      try {
        result = await entry.runtime.fork(entryId);
      } catch (error) {
        this.cache.delete(userId);
        throw error;
      }
      if (result.cancelled) throw new Error("会话分叉已取消。");
      entry.lastAccess = Date.now();
      const session = this.session(entry);
      if (session.sessionFile) {
        try {
          await access(session.sessionFile);
          await this.writeActiveSessionPointer(userId, { file: basename(session.sessionFile) });
        } catch {
          await this.writeActiveSessionPointer(userId, { cleared: true });
        }
      } else {
        await this.writeActiveSessionPointer(userId, { cleared: true });
      }
      const model = session.model;
      if (!model) throw new Error("分叉后的会话没有可用模型");
      return {
        id: session.sessionId,
        file: session.sessionFile,
        name: session.sessionName,
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
        context: session.getContextUsage(),
        selectedText: result.selectedText,
      };
    });
  }

  /** 从当前叶节点克隆为独立会话，与 pi /clone 核心语义一致 */
  async cloneSession(userId: string): Promise<SessionStatusInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const currentSession = this.session(entry);
      const leafId = currentSession.sessionManager.getLeafId();
      if (!leafId) throw backendError("session.not_found", "当前会话还没有可克隆的内容。");
      if (currentSession.sessionFile) {
        try {
          await access(currentSession.sessionFile);
        } catch {
          throw backendError("session.not_found", "当前会话尚未完成首轮对话，请先完成一次回复后再克隆。");
        }
      }

      let result;
      try {
        result = await entry.runtime.fork(leafId, { position: "at" });
      } catch (error) {
        this.cache.delete(userId);
        throw error;
      }
      if (result.cancelled) throw new Error("会话克隆已取消。");
      entry.lastAccess = Date.now();
      const session = this.session(entry);
      await this.rememberActiveSessionFile(userId, session.sessionFile);
      const model = session.model;
      if (!model) throw new Error("克隆后的会话没有可用模型");
      return {
        id: session.sessionId,
        file: session.sessionFile,
        name: session.sessionName,
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
        context: session.getContextUsage(),
      };
    });
  }

  /** pi /tree 是否跳过“生成分支摘要”询问；只读取公开设置。 */
  async getBranchSummarySkipPrompt(userId: string): Promise<boolean> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      return entry.runtime.services.settingsManager.getBranchSummarySkipPrompt();
    });
  }

  /** 列出当前会话树节点，保持 pi 树结构顺序 */
  async listTreePoints(userId: string): Promise<TreePointInfo[]> {
    return this.enqueueForUser(userId, async () => {
      const session = this.session(await this.getEntry(userId));
      const leafId = session.sessionManager.getLeafId();
      const points: TreePointInfo[] = [];
      const visit = (nodes: ReturnType<AgentSession["sessionManager"]["getTree"]>, depth: number) => {
        for (const node of nodes) {
          points.push({
            entryId: node.entry.id,
            depth,
            current: node.entry.id === leafId,
            label: treeEntryLabel(node.entry, node.label).slice(0, 120),
          });
          visit(node.children, depth + 1);
        }
      };
      visit(session.sessionManager.getTree(), 0);
      return points.slice(-100);
    });
  }

  /** 在当前会话文件内切换树节点；默认不生成被放弃分支的摘要 */
  async navigateTree(
    userId: string,
    entryId: string,
    options?: { summarize?: boolean; customInstructions?: string },
  ): Promise<TreeNavigateResultInfo> {
    return this.enqueueForUser(userId, async (generation) => {
      const willSummarize = options?.summarize === true;
      if (willSummarize) {
        this.abortedOperations.delete(userId);
        this.activeOperations.set(userId, "tree_summary");
      }
      let entry: CacheEntry | undefined;
      try {
        entry = await this.getEntry(userId);
        if (willSummarize && ((this.queueGenerations.get(userId) ?? 0) !== generation || this.abortedOperations.delete(userId))) {
          throw backendError("operation.aborted", "会话树切换已中止。");
        }
        const session = this.session(entry);
        const points = session.sessionManager.getTree();
        const contains = (nodes: typeof points): boolean => nodes.some(
          (node) => node.entry.id === entryId || contains(node.children as typeof points),
        );
        if (!contains(points)) throw backendError("session.not_found", "会话树节点不存在或不属于当前会话。");
        if (session.sessionManager.getLeafId() === entryId) throw new Error("当前已经位于该节点。");

        const result = await session.navigateTree(entryId, {
          summarize: options?.summarize ?? false,
          customInstructions: options?.customInstructions,
        });
        if (result.aborted) throw backendError("operation.aborted", "会话树切换已中止。");
        if (result.cancelled) throw new Error("会话树切换已取消。");
        entry.lastAccess = Date.now();
        const model = session.model;
        if (!model) throw new Error("切换后的会话没有可用模型");
        return {
          id: session.sessionId,
          file: session.sessionFile,
          name: session.sessionName,
          model: { provider: model.provider, id: model.id, name: model.name, current: true },
          context: session.getContextUsage(),
          editorText: result.editorText,
        };
      } finally {
        if (entry) entry.lastAccess = Date.now();
        if (willSummarize) {
          this.abortedOperations.delete(userId);
          if (this.activeOperations.get(userId) === "tree_summary") this.activeOperations.delete(userId);
        }
      }
    });
  }

  /** 导出当前会话到用户工作区，不自动外发 */
  async exportSession(
    userId: string,
    outputPath: string,
    format: "html" | "jsonl",
  ): Promise<ExportResultInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const entries = session.sessionManager.getEntries();
      if (entries.length === 0) {
        throw backendError("session.not_found", "当前会话还没有可导出的对话内容，先聊几句后再试。");
      }
      if (format === "html") {
        if (!session.sessionFile) {
          throw backendError("session.incompatible", "当前为内存会话，不支持导出 HTML；可发送 `/export exports/session.jsonl` 导出 JSONL。");
        }
        try {
          await access(session.sessionFile);
        } catch {
          throw backendError("session.not_found", "当前会话尚未完成首轮对话，请先完成一次回复后再导出。");
        }
      }
      const output = await this.userSpace.resolveWorkspaceOutputPath(this.actualUserId(userId), outputPath);
      const path = format === "jsonl"
        ? session.exportToJsonl(output.path)
        : await session.exportToHtml(output.path);
      entry.lastAccess = Date.now();
      return { path, relativePath: output.relativePath, format };
    });
  }

  /** 从已校验的用户工作区 JSONL 导入并替换当前会话 */
  async importSession(userId: string, inputPath: string): Promise<SessionStatusInfo> {
    return this.enqueueForUser(userId, async () => {
      const binding = this.binding(userId);
      if (this.sessionMode === "memory" || binding.ephemeral) {
        throw backendError("session.incompatible", "当前为内存会话模式，不支持导入 JSONL 会话文件。");
      }
      const actualUserId = binding.userId;
      const workspaceDir = this.userSpace.workspace(actualUserId);
      const input = await this.userSpace.readWorkspaceFile(actualUserId, inputPath);
      if (!input.relativePath.toLowerCase().endsWith(".jsonl")) {
        throw new Error("只能导入 .jsonl 会话文件。");
      }
      // 前置校验 JSONL 头并重写 cwd 为当前用户工作区，避免继承外来宿主机路径或触发 SDK 暴露宿主路径
      const rawLines = input.data.toString("utf-8").split(/\r?\n/);
      const firstIdx = rawLines.findIndex((line) => line.trim().length > 0);
      let rewrittenHeader: string | undefined;
      if (firstIdx >= 0) {
        try {
          const parsed = JSON.parse(rawLines[firstIdx]!) as Record<string, unknown>;
          if (parsed?.type === "session" && typeof parsed.id === "string" && parsed.id.trim().length > 0) {
            rewrittenHeader = JSON.stringify({ ...parsed, cwd: workspaceDir });
          }
        } catch {
          rewrittenHeader = undefined;
        }
      }
      if (!rewrittenHeader) {
        throw backendError("session.incompatible", `文件 \`${input.relativePath}\` 不是有效的会话 JSONL 文件。`);
      }

      const entry = await this.getEntry(userId);
      const sessionsDir = this.session(entry).sessionManager.getSessionDir();
      const stagingDir = await mkdtemp(join(tmpdir(), "di-import-"));
      let targetFileName = basename(input.path);
      if (sessionsDir) {
        const candidateDest = join(sessionsDir, targetFileName);
        try {
          await access(candidateDest);
          targetFileName = `imported-${Date.now()}-${randomUUID().slice(0, 8)}-${targetFileName}`;
        } catch {
          // 目标不存在时保留原文件名
        }
      }
      const importSourcePath = join(stagingDir, targetFileName);
      rawLines[firstIdx] = rewrittenHeader;
      await writeFile(importSourcePath, rawLines.join("\n"), { encoding: "utf-8", mode: 0o600 });

      let result;
      try {
        result = await entry.runtime.importFromJsonl(importSourcePath, workspaceDir);
      } catch (error) {
        this.cache.delete(userId);
        throw error;
      } finally {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (result.cancelled) throw new Error("会话导入已取消。");
      entry.lastAccess = Date.now();
      const session = this.session(entry);
      await this.rememberActiveSessionFile(userId, session.sessionFile);
      const model = session.model;
      if (!model) throw new Error("导入后的会话没有可用模型");
      return {
        id: session.sessionId,
        file: session.sessionFile,
        name: session.sessionName,
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
        context: session.getContextUsage(),
      };
    });
  }

  private migrationMessages(entries: SessionEntry[]): { messages: MigratedMessage[]; warnings: string[]; model?: { provider: string; id: string } } {
    const messages: MigratedMessage[] = [];
    const warnings = new Set<string>();
    let model: { provider: string; id: string } | undefined;
    for (const entry of entries) {
      if (entry.type === "model_change") {
        model = { provider: entry.provider, id: entry.modelId };
        continue;
      }
      if (entry.type === "compaction" || entry.type === "branch_summary") {
        warnings.add("pi compaction/branch summary 未作为普通消息迁移。");
        continue;
      }
      if (entry.type !== "message") continue;
      const message = entry.message as { role?: string; content?: unknown; timestamp?: number; provider?: string; model?: string };
      if (message.role !== "user" && message.role !== "assistant") {
        warnings.add("工具结果、Extension 消息和其他 pi 专属消息未迁移。");
        continue;
      }
      const text = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.filter((block): block is { type?: string; text?: string } => typeof block === "object" && block !== null)
            .filter((block) => block.type === "text").map((block) => block.text ?? "").join("")
          : "";
      if (!text) {
        warnings.add("不含文本的图片、思考或工具内容未迁移。");
        continue;
      }
      if (message.role === "assistant" && message.provider && message.model) model = { provider: message.provider, id: message.model };
      messages.push({ role: message.role, text, timestamp: message.timestamp ?? Date.parse(entry.timestamp) });
    }
    return { messages, warnings: [...warnings], model };
  }

  async exportSessions(input: OpenUserRuntimeInput): Promise<AgentMigrationBundle> {
    if (input.workspaceDir !== this.userSpace.workspace(input.userId) || input.agentDir !== this.userSpace.agentDir(input.userId)) {
      throw backendError("runtime.invalidated", "用户 runtime 目录与当前 DI 用户空间不一致。");
    }
    const infos = await SessionManager.list(input.workspaceDir, this.userSpace.sessionsDir(input.userId, input.conversationScope));
    const sessions = infos.map((info) => {
      const manager = SessionManager.open(info.path, this.userSpace.sessionsDir(input.userId, input.conversationScope), input.workspaceDir);
      const migrated = this.migrationMessages(manager.getBranch());
      return {
        sourceSessionId: info.id,
        name: info.name,
        model: migrated.model,
        created: info.created.getTime(),
        modified: info.modified.getTime(),
        messages: migrated.messages,
        warnings: migrated.warnings,
      };
    });
    return sealMigrationBundle({
      format: "di.agent-migration",
      version: 1,
      sourceBackendId: this.id,
      userId: input.userId,
      conversationScope: input.conversationScope,
      exportedAt: Date.now(),
      sessions,
      warnings: ["迁移包只包含活动分支的用户/助手文本，不包含凭据、Provider 配置、工具详情或 Extension 私有状态。"],
    });
  }

  async preflightImport(input: OpenUserRuntimeInput, bundle: AgentMigrationBundle): Promise<AgentMigrationPreflight> {
    const unsupported: string[] = [];
    if (bundle.format !== "di.agent-migration" || bundle.version !== 1) unsupported.push("migration-format");
    if (!verifyMigrationBundle(bundle)) unsupported.push("integrity");
    unsupported.push(...validateMigrationBundleShape(bundle));
    if (bundle.userId !== input.userId) unsupported.push("user-mismatch");
    if (JSON.stringify(bundle.conversationScope) !== JSON.stringify(input.conversationScope)) unsupported.push("scope-mismatch");
    const modelRuntime = await this.configService.createModelRuntime(input.userId);
    const models = (await modelRuntime.getAvailable()).map((model) => ({ provider: model.provider, id: model.id }));
    const warnings = [...bundle.warnings, ...bundle.sessions.flatMap((session) => session.warnings)];
    for (const session of bundle.sessions) {
      if (session.model && !models.some((model) => model.provider === session.model!.provider && model.id === session.model!.id)) {
        warnings.push(`模型 ${session.model.provider}/${session.model.id} 不可用，将使用目标 Backend 默认模型。`);
      }
    }
    return {
      compatible: unsupported.length === 0,
      sessions: bundle.sessions.length,
      messages: bundle.sessions.reduce((sum, session) => sum + session.messages.length, 0),
      warnings: [...new Set(warnings)],
      unsupported,
    };
  }

  async importSessions(input: OpenUserRuntimeInput, bundle: AgentMigrationBundle): Promise<AgentMigrationImportResult> {
    const preflight = await this.preflightImport(input, bundle);
    if (!preflight.compatible) throw backendError("session.incompatible", `迁移包不兼容：${preflight.unsupported.join(", ")}`);
    const modelRuntime = await this.configService.createModelRuntime(input.userId);
    const targetIds: string[] = [];
    const targetPaths: string[] = [];
    try {
      for (const source of bundle.sessions) {
        const manager = SessionManager.create(input.workspaceDir, this.userSpace.sessionsDir(input.userId, input.conversationScope));
        const path = manager.getSessionFile();
        if (path) targetPaths.push(path);
        for (const message of source.messages) {
        if (message.role === "user") {
          manager.appendMessage({ role: "user", content: message.text, timestamp: message.timestamp });
        } else {
          const selected = source.model ? modelRuntime.getModel(source.model.provider, source.model.id) : undefined;
          manager.appendMessage({
            role: "assistant",
            content: [{ type: "text", text: message.text }],
            api: selected?.api ?? "openai-completions",
            provider: selected?.provider ?? source.model?.provider ?? "migrated",
            model: selected?.id ?? source.model?.id ?? "unknown",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: message.timestamp,
          });
        }
      }
        if (source.name) manager.appendSessionInfo(source.name);
        targetIds.push(manager.getSessionId());
      }
    } catch (error) {
      await Promise.all(targetPaths.map((path) => rm(path, { force: true })));
      throw error;
    }
    await this.invalidateUserCaches(input.userId);
    return { importedSessions: targetIds.length, importedMessages: preflight.messages, sessionIds: targetIds, warnings: preflight.warnings };
  }

  async listActiveRuntimes(): Promise<ActiveRuntimeInfo[]> {
    const userIds = new Set([
      ...this.userRuntimes.keys(),
      ...this.cache.keys(),
      ...this.userQueues.keys(),
      ...this.activeOperations.keys(),
    ]);
    return [...userIds].sort().map((runtimeKey) => ({
      userId: this.actualUserId(runtimeKey),
      conversationScope: this.binding(runtimeKey).scope
        ? { kind: this.binding(runtimeKey).scope!.kind, key: runtimeKey.slice(runtimeKey.lastIndexOf(":") + 1) }
        : undefined,
      activeOperation: this.activeOperations.get(runtimeKey),
      queued: this.userQueues.has(runtimeKey),
      queuedRequests: this.pendingOperationCounts.get(runtimeKey) ?? 0,
      cached: this.cache.has(runtimeKey),
      lastAccess: this.cache.get(runtimeKey)?.lastAccess,
    }));
  }

  async abortUser(userId: string): Promise<RuntimeAbortInfo> {
    const keys = [...this.runtimeBindings].filter(([, binding]) => binding.userId === userId).map(([key]) => key);
    if (keys.length === 0) keys.push(userId);
    const results = await Promise.all(keys.map((key) => this.abort(key)));
    return {
      userId,
      aborted: results.some((result) => result.aborted),
      clearedQueuedRequests: results.some((result) => result.clearedQueuedRequests),
    };
  }

  async invalidateUser(userId: string): Promise<boolean> {
    const keys = [...this.runtimeBindings].filter(([, binding]) => binding.userId === userId).map(([key]) => key);
    if (keys.length === 0 && (this.cache.has(userId) || this.userRuntimes.has(userId))) keys.push(userId);
    for (const key of keys) {
      this.userRuntimes.get(key)?.invalidateFromBackend();
      this.userRuntimes.delete(key);
      if (this.activeOperations.has(key) || this.userQueues.has(key)) {
        await this.abort(key);
      }
      await this.invalidate(key);
      this.retireBinding(key);
    }
    await this.browser?.closeUser(userId).catch(() => undefined);
    return keys.length > 0;
  }

  /** 丢弃用户所有 scope 的底层缓存，但保留已发放 handle。 */
  async invalidateUserCaches(userId: string): Promise<void> {
    const keys = [...this.runtimeBindings].filter(([, binding]) => binding.userId === userId).map(([key]) => key);
    if (keys.length === 0) keys.push(userId);
    await Promise.all(keys.map((key) => this.invalidate(key)));
  }

  /** 丢弃单个 runtime scope 缓存；若当前正在流式执行或仍有排队任务则标记为脏以便下轮安全重建。 */
  async invalidate(userId: string): Promise<void> {
    const entry = this.cache.get(userId);
    if (!entry) return;
    if (this.activeOperations.has(userId) || this.userQueues.has(userId) || this.session(entry).isStreaming) {
      entry.globalConfigVersion = "__dirty__";
      return;
    }
    this.cache.delete(userId);
    await entry.runtime.dispose();
  }

  /** 重载当前用户的 pi 资源，不重启共享 daemon */
  async reload(userId: string): Promise<void> {
    await this.enqueueForUser(userId, async () => {
      await ensureBuiltinDiGuideSkill(this.userSpace.home(this.actualUserId(userId))).catch(() => undefined);
      const entry = await this.getEntry(userId);
      await this.session(entry).reload();
      entry.lastAccess = Date.now();
    });
  }

  /** 通过用户会话列表中的稳定 session id 恢复历史会话 */
  async resumeSession(userId: string, sessionId: string): Promise<SessionStatusInfo> {
    return this.enqueueForUser(userId, async () => {
      const sessions = await SessionManager.list(
        this.userSpace.workspace(this.actualUserId(userId)),
        this.userSpace.sessionsDir(this.actualUserId(userId), this.binding(userId).scope),
      );
      const selected = sessions.find((session) => session.id === sessionId);
      if (!selected) throw backendError("session.not_found", "会话不存在或不属于当前用户。");

      const entry = await this.getEntry(userId);
      let result;
      try {
        result = await entry.runtime.switchSession(selected.path, {
          cwdOverride: this.userSpace.workspace(this.actualUserId(userId)),
        });
      } catch (error) {
        this.cache.delete(userId);
        throw error;
      }
      if (result.cancelled) throw new Error("会话恢复已取消。");
      entry.lastAccess = Date.now();
      const session = this.session(entry);
      await this.rememberActiveSessionFile(userId, session.sessionFile);
      const model = session.model;
      if (!model) throw new Error("恢复后的会话没有可用模型");
      return {
        id: session.sessionId,
        file: session.sessionFile,
        name: session.sessionName,
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
        context: session.getContextUsage(),
      };
    });
  }

  /** 使用 runtime 正确创建新会话并触发扩展生命周期 */
  async resetSession(userId: string): Promise<void> {
    await this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      let result;
      try {
        result = await entry.runtime.newSession();
      } catch (error) {
        this.cache.delete(userId);
        throw error;
      }
      if (result.cancelled) throw new Error("新会话创建已取消。");
      await this.writeActiveSessionPointer(userId, { cleared: true });
      entry.lastAccess = Date.now();
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    const activeKeys = new Set([...this.activeOperations.keys(), ...this.userQueues.keys()]);
    await Promise.allSettled([...activeKeys].map((key) => this.abort(key)));
    await Promise.allSettled(this.userQueues.values());
    this.userQueues.clear();
    this.queueGenerations.clear();
    this.pendingOperationCounts.clear();
    this.activeOperations.clear();
    this.activeAbortControllers.clear();
    this.abortedOperations.clear();
    this.retiredBindings.clear();
    for (const runtime of this.userRuntimes.values()) runtime.invalidateFromBackend();
    this.userRuntimes.clear();
    this.runtimeBindings.clear();
    await Promise.allSettled([...this.cache.values()].map((entry) => entry.runtime.dispose()));
    this.cache.clear();
    await this.browser?.shutdown().catch(() => undefined);
  }
}
