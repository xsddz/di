/**
 * ChatService：会话运行时、缓存、模型切换与对话执行。
 *
 * 每用户一组 pi AgentSessionRuntime，可正确执行 new/resume 等会话替换。
 * 普通操作按用户串行；abort 可绕过队列立即中止当前生成，并使尚未开始的旧请求失效。
 */
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  resolveModelScopeWithDiagnostics,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionEvent,
  AgentSessionRuntime,
  CompactionResult,
  CreateAgentSessionRuntimeFactory,
  SessionInfo,
} from "@earendil-works/pi-coding-agent";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ConfigService } from "../config/config-service.js";
import type { UserSpace } from "../userspace/user-space.js";

const IDLE_MS = 30 * 60 * 1000;
const MAX_RESUME_SESSIONS = 100;

type AnyModel = Model<Api>;
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

interface SessionLike {
  prompt(text: string, options?: { images?: ImageContent[] }): Promise<void>;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  setModel(model: AnyModel, options?: { persist?: boolean }): Promise<void>;
  setThinkingLevel(level: ThinkingLevel, options?: { persist?: boolean }): void;
  getAvailableThinkingLevels(): ThinkingLevel[];
  supportsThinking(): boolean;
  readonly thinkingLevel: ThinkingLevel;
  readonly scopedModels: ReadonlyArray<{ model: AnyModel; thinkingLevel?: ThinkingLevel }>;
  getContextUsage(): ContextUsageInfo | undefined;
  getSessionStats(): SessionStatsInfo;
  compact(customInstructions?: string): Promise<CompactionResult>;
  abortCompaction(): void;
  abort(): Promise<void>;
  dispose(): void;
  readonly isStreaming: boolean;
  readonly messages: unknown[];
  readonly model?: AnyModel;
  readonly sessionId: string;
  readonly sessionFile?: string;
  readonly sessionName?: string;
}

interface CacheEntry {
  runtime: AgentSessionRuntime;
  lastAccess: number;
}

class QueueCancelledError extends Error {
  constructor() {
    super("请求已由 /abort 取消。");
    this.name = "QueueCancelledError";
  }
}

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
  current: boolean;
}

export interface ChatReply {
  text: string;
  aborted: boolean;
  model: { provider: string; id: string };
  context: ContextUsageInfo | undefined;
}

export interface SessionStatusInfo {
  id: string;
  file?: string;
  name?: string;
  model: ModelInfo;
  context: ContextUsageInfo | undefined;
}

export interface SessionStatsInfo {
  sessionFile: string | undefined;
  sessionId: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  contextUsage?: ContextUsageInfo;
}

export interface SavedSessionInfo {
  id: string;
  path: string;
  name?: string;
  firstMessage: string;
  messageCount: number;
  created: Date;
  modified: Date;
  current: boolean;
}

export interface AbortResult {
  aborted: boolean;
  clearedQueuedRequests: boolean;
}

export interface ThinkingInfo {
  current: ThinkingLevel;
  available: ThinkingLevel[];
  supported: boolean;
  model: ModelInfo;
}

export interface CompactResultInfo {
  tokensBefore: number;
  estimatedTokensAfter?: number;
  context: ContextUsageInfo | undefined;
  model: ModelInfo;
}

/** 从消息列表提取最后一条 assistant 消息的文本 */
function lastAssistant(messages: unknown[]):
  | { content?: Array<{ type?: string; text?: string }>; stopReason?: string }
  | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as
      | { role?: string; content?: Array<{ type?: string; text?: string }>; stopReason?: string }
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

export class ChatService {
  private cache = new Map<string, CacheEntry>();
  private userQueues = new Map<string, Promise<void>>();
  private queueGenerations = new Map<string, number>();
  private activeOperations = new Map<string, "chat" | "compact">();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly userSpace: UserSpace,
    private readonly configService: ConfigService,
  ) {}

  private session(entry: CacheEntry): SessionLike {
    return entry.runtime.session as unknown as SessionLike;
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.cache) {
        if (now - entry.lastAccess > IDLE_MS && !this.session(entry).isStreaming) {
          void entry.runtime.dispose();
          this.cache.delete(key);
        }
      }
    }, 60 * 1000);
    this.sweeper.unref?.();
  }

  private async ensureDefaultModel(
    settingsManager: SettingsManager,
    modelRuntime: ModelRuntime,
  ): Promise<void> {
    if (settingsManager.getDefaultModel()) return;
    const configured = await this.configService.getGlobalDefaultModel();
    let chosen: { provider: string; id: string } | undefined = configured ?? undefined;
    if (!chosen) {
      const first = (await modelRuntime.getAvailable())[0];
      if (first) chosen = { provider: first.provider, id: first.id };
    }
    if (!chosen) throw new Error("没有可用的模型：请配置 models.json 与 auth.json");
    settingsManager.setDefaultModelAndProvider(chosen.provider, chosen.id);
    await settingsManager.flush();
  }

  private resolveInitialModel(
    sessionManager: SessionManager,
    settingsManager: SettingsManager,
    modelRuntime: ModelRuntime,
  ): AnyModel {
    const restored = sessionManager.buildSessionContext().model;
    if (restored) {
      const restoredModel = modelRuntime.getModel(restored.provider, restored.modelId);
      if (restoredModel) return restoredModel;
    }

    const provider = settingsManager.getDefaultProvider();
    const modelId = settingsManager.getDefaultModel();
    const fallback = provider && modelId ? modelRuntime.getModel(provider, modelId) : undefined;
    if (!fallback) {
      throw new Error(`默认模型不存在: ${provider ?? "(未设置)"}/${modelId ?? "(未设置)"}`);
    }
    return fallback;
  }

  private runtimeFactory(userId: string): CreateAgentSessionRuntimeFactory {
    return async ({ cwd, sessionManager, sessionStartEvent }) => {
      const agentDir = this.userSpace.agentDir(userId);
      const settingsManager = SettingsManager.create(cwd, agentDir);
      const modelRuntime = await this.configService.createModelRuntime(userId);
      await this.ensureDefaultModel(settingsManager, modelRuntime);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
      });
      const model = this.resolveInitialModel(sessionManager, settingsManager, modelRuntime);
      const enabledModels = settingsManager.getEnabledModels();
      const scopedModels = enabledModels?.length
        ? (await resolveModelScopeWithDiagnostics(enabledModels, modelRuntime)).scopedModels
        : [];
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          // 自定义 provider 必须显式传入，避免回退为 unknown/unknown
          model,
          scopedModels,
        })),
        services,
        diagnostics: services.diagnostics,
      };
    };
  }

  private async createEntry(userId: string): Promise<CacheEntry> {
    const cwd = this.userSpace.workspace(userId);
    const agentDir = this.userSpace.agentDir(userId);
    const runtime = await createAgentSessionRuntime(this.runtimeFactory(userId), {
      cwd,
      agentDir,
      sessionManager: SessionManager.create(cwd, this.userSpace.sessionsDir(userId)),
    });
    return { runtime, lastAccess: Date.now() };
  }

  private async getEntry(userId: string): Promise<CacheEntry> {
    this.startSweeper();
    const cached = this.cache.get(userId);
    if (cached) {
      cached.lastAccess = Date.now();
      return cached;
    }
    await this.userSpace.ensureHome(userId);
    const entry = await this.createEntry(userId);
    this.cache.set(userId, entry);
    return entry;
  }

  private enqueueForUser<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.userQueues.get(userId) ?? Promise.resolve();
    const generation = this.queueGenerations.get(userId) ?? 0;
    const result = previous.catch(() => undefined).then(async () => {
      if ((this.queueGenerations.get(userId) ?? 0) !== generation) {
        throw new QueueCancelledError();
      }
      return task();
    });
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.userQueues.set(userId, tail);
    void tail.then(() => {
      if (this.userQueues.get(userId) === tail) this.userQueues.delete(userId);
    });
    return result;
  }

  /** 执行一轮对话；同一用户请求自动排队，并可上报当前 assistant 文本完整快照 */
  async chat(
    userId: string,
    text: string,
    onProgress?: (text: string) => Promise<void>,
    images?: ImageContent[],
  ): Promise<ChatReply> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      this.activeOperations.set(userId, "chat");
      let progressTail = Promise.resolve();
      const unsubscribe = onProgress
        ? session.subscribe((event) => {
            if (
              event.type !== "message_update" ||
              event.assistantMessageEvent.type !== "text_delta"
            ) return;
            const snapshot = event.assistantMessageEvent.partial.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("")
              .trim();
            if (snapshot) {
              progressTail = progressTail
                .then(() => onProgress(snapshot))
                .catch(() => undefined);
            }
          })
        : undefined;
      try {
        await session.prompt(text, images?.length ? { images } : undefined);
        const model = session.model;
        return {
          text: extractAssistantText(session.messages),
          aborted: lastAssistant(session.messages)?.stopReason === "aborted",
          model: { provider: model?.provider ?? "unknown", id: model?.id ?? "unknown" },
          context: session.getContextUsage(),
        };
      } finally {
        unsubscribe?.();
        await progressTail;
        if (this.activeOperations.get(userId) === "chat") this.activeOperations.delete(userId);
      }
    });
  }

  /** 立即中止活跃生成，并取消尚未开始的旧队列任务 */
  async abort(userId: string): Promise<AbortResult> {
    const previous = this.userQueues.get(userId);
    this.queueGenerations.set(userId, (this.queueGenerations.get(userId) ?? 0) + 1);

    const entry = this.cache.get(userId);
    const session = entry ? this.session(entry) : undefined;
    const operation = this.activeOperations.get(userId);
    if (operation === "chat") await session?.abort();
    if (operation === "compact") session?.abortCompaction();
    return {
      aborted: operation !== undefined,
      clearedQueuedRequests: previous !== undefined,
    };
  }

  /** 使用当前模型手动压缩上下文 */
  async compact(userId: string, instructions?: string): Promise<CompactResultInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      if (session.messages.length === 0) throw new Error("当前会话没有可压缩的上下文。");
      let result: CompactionResult;
      this.activeOperations.set(userId, "compact");
      try {
        result = await session.compact(instructions || undefined);
      } catch (error) {
        if (error instanceof Error && error.message.includes("Nothing to compact")) {
          throw new Error("当前上下文较短，暂不需要压缩。");
        }
        throw error;
      } finally {
        if (this.activeOperations.get(userId) === "compact") this.activeOperations.delete(userId);
      }
      const model = session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      return {
        tokensBefore: result.tokensBefore,
        estimatedTokensAfter: result.estimatedTokensAfter,
        context: session.getContextUsage(),
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
      };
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

  /** 按 pi /thinking 原生语义切换当前会话等级，不修改用户默认值 */
  async setThinking(userId: string, level: ThinkingLevel): Promise<ThinkingInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const session = this.session(entry);
      const model = session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      const available = session.getAvailableThinkingLevels();
      if (!available.includes(level)) {
        throw new Error(`当前模型不支持思考等级 ${level}。可用等级：${available.join(", ") || "无"}`);
      }
      session.setThinkingLevel(level, { persist: false });
      return {
        current: session.thinkingLevel,
        available: session.getAvailableThinkingLevels(),
        supported: session.supportsThinking(),
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
      };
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

  /** 按 pi /model 原生语义切换当前会话模型，不修改用户默认值 */
  async switchModel(userId: string, provider: string, modelId: string): Promise<ModelInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const { modelRuntime } = entry.runtime.services;
      const model = modelRuntime.getModel(provider, modelId);
      if (!model) throw new Error(`模型不存在: ${provider}/${modelId}`);
      const scoped = this.session(entry).scopedModels;
      if (
        scoped.length > 0 &&
        !scoped.some((item) => item.model.provider === model.provider && item.model.id === model.id)
      ) {
        throw new Error(`模型不在当前会话允许的模型范围内: ${provider}/${modelId}`);
      }
      const hasAuth =
        modelRuntime.hasConfiguredAuth(provider) || (await modelRuntime.checkAuth(provider)) !== undefined;
      if (!hasAuth) throw new Error(`模型 ${provider}/${modelId} 没有可用凭据`);

      await this.session(entry).setModel(model, { persist: false });
      entry.lastAccess = Date.now();
      return { provider, id: modelId, name: model.name, current: true };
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
      const session = this.session(await this.getEntry(userId));
      return session.getSessionStats();
    });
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
        this.userSpace.workspace(userId),
        this.userSpace.sessionsDir(userId),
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

  /** 通过用户会话列表中的稳定 session id 恢复历史会话 */
  async resumeSession(userId: string, sessionId: string): Promise<SessionStatusInfo> {
    return this.enqueueForUser(userId, async () => {
      const sessions = await SessionManager.list(
        this.userSpace.workspace(userId),
        this.userSpace.sessionsDir(userId),
      );
      const selected = sessions.find((session) => session.id === sessionId);
      if (!selected) throw new Error("会话不存在或不属于当前用户。");

      const entry = await this.getEntry(userId);
      const result = await entry.runtime.switchSession(selected.path, {
        cwdOverride: this.userSpace.workspace(userId),
      });
      if (result.cancelled) throw new Error("会话恢复已取消。");
      entry.lastAccess = Date.now();
      const session = this.session(entry);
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
      const result = await entry.runtime.newSession();
      if (result.cancelled) throw new Error("新会话创建已取消。");
      entry.lastAccess = Date.now();
    });
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await Promise.allSettled(this.userQueues.values());
    this.userQueues.clear();
    this.queueGenerations.clear();
    this.activeOperations.clear();
    await Promise.allSettled([...this.cache.values()].map((entry) => entry.runtime.dispose()));
    this.cache.clear();
  }
}
