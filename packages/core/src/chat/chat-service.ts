/**
 * ChatService：会话创建、缓存、模型切换与对话执行。
 *
 * 每用户一组 pi 实例级组件（SessionManager / ResourceLoader /
 * ModelRuntime / SettingsManager），家目录内隔离。同一用户的全部会话操作
 * 通过独立队列串行执行，不同用户可以并行。
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ConfigService } from "../config/config-service.js";
import type { UserSpace } from "../userspace/user-space.js";

const IDLE_MS = 30 * 60 * 1000;

type AnyModel = Model<Api>;

export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

interface SessionLike {
  prompt(text: string): Promise<void>;
  setModel(model: AnyModel): Promise<void>;
  getContextUsage(): ContextUsageInfo | undefined;
  dispose(): void;
  messages: unknown[];
  model?: AnyModel;
}

interface CacheEntry {
  session: SessionLike;
  modelRuntime: ModelRuntime;
  settingsManager: SettingsManager;
  lastAccess: number;
}

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
  current: boolean;
}

export interface ChatReply {
  text: string;
  model: { provider: string; id: string };
  context: ContextUsageInfo | undefined;
}

export interface SessionStatusInfo {
  model: ModelInfo;
  context: ContextUsageInfo | undefined;
}

/** 从消息列表提取最后一条 assistant 消息的文本 */
export function extractAssistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as
      | { role?: string; content?: Array<{ type?: string; text?: string }> }
      | undefined;
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      return m.content
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("")
        .trim();
    }
  }
  return "";
}

export class ChatService {
  private cache = new Map<string, CacheEntry>();
  private userQueues = new Map<string, Promise<void>>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly userSpace: UserSpace,
    private readonly configService: ConfigService,
  ) {}

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.cache) {
        if (now - entry.lastAccess > IDLE_MS) {
          entry.session.dispose();
          this.cache.delete(key);
        }
      }
    }, 60 * 1000);
    this.sweeper.unref?.();
  }

  private async createEntry(userId: string): Promise<CacheEntry> {
    const cwd = this.userSpace.workspace(userId);
    const agentDir = this.userSpace.agentDir(userId);
    const sessionManager = SessionManager.create(cwd, this.userSpace.sessionsDir(userId));
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const modelRuntime = await this.configService.createModelRuntime(userId);

    // 首次使用：优先全局默认模型，否则取第一个有凭据的可用模型
    if (!settingsManager.getDefaultModel()) {
      const configured = await this.configService.getGlobalDefaultModel();
      let chosen: { provider: string; id: string } | undefined = configured ?? undefined;
      if (!chosen) {
        const first = (await modelRuntime.getAvailable())[0];
        if (first) chosen = { provider: first.provider, id: first.id };
      }
      if (!chosen) {
        throw new Error("没有可用的模型：请配置 models.json 与 auth.json");
      }
      settingsManager.setDefaultModelAndProvider(chosen.provider, chosen.id);
      await settingsManager.flush();
    }

    const provider = settingsManager.getDefaultProvider();
    const modelId = settingsManager.getDefaultModel();
    const selectedModel = provider && modelId ? modelRuntime.getModel(provider, modelId) : undefined;
    if (!selectedModel) {
      throw new Error(`默认模型不存在: ${provider ?? "(未设置)"}/${modelId ?? "(未设置)"}`);
    }

    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
    await loader.reload();
    const { session } = await createAgentSession({
      sessionManager,
      resourceLoader: loader,
      settingsManager,
      modelRuntime,
      // 自定义 provider 必须显式传入，避免 SDK 自动选择回退为 unknown/unknown
      model: selectedModel,
    });

    return {
      session: session as unknown as SessionLike,
      modelRuntime,
      settingsManager,
      lastAccess: Date.now(),
    };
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
    const result = previous.catch(() => undefined).then(task);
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

  /** 执行一轮对话；同一用户请求自动排队 */
  async chat(userId: string, text: string): Promise<ChatReply> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      await entry.session.prompt(text);
      const model = entry.session.model;
      return {
        text: extractAssistantText(entry.session.messages),
        model: {
          provider: model?.provider ?? "unknown",
          id: model?.id ?? "unknown",
        },
        context: entry.session.getContextUsage(),
      };
    });
  }

  /** 返回用户当前可用模型及当前选中项 */
  async listModels(userId: string): Promise<ModelInfo[]> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const current = entry.session.model;
      const available = await entry.modelRuntime.getAvailable();
      return available.map((model) => ({
        provider: model.provider,
        id: model.id,
        name: model.name,
        current: model.provider === current?.provider && model.id === current?.id,
      }));
    });
  }

  /** 切换当前会话模型并持久化为该用户的默认模型 */
  async switchModel(userId: string, provider: string, modelId: string): Promise<ModelInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const model = entry.modelRuntime.getModel(provider, modelId);
      if (!model) throw new Error(`模型不存在: ${provider}/${modelId}`);

      const hasAuth =
        entry.modelRuntime.hasConfiguredAuth(provider) ||
        (await entry.modelRuntime.checkAuth(provider)) !== undefined;
      if (!hasAuth) throw new Error(`模型 ${provider}/${modelId} 没有可用凭据`);

      await entry.session.setModel(model);
      entry.settingsManager.setDefaultModelAndProvider(provider, modelId);
      await entry.settingsManager.flush();
      entry.lastAccess = Date.now();
      return { provider, id: modelId, name: model.name, current: true };
    });
  }

  async getCurrentModel(userId: string): Promise<ModelInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const model = entry.session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      return { provider: model.provider, id: model.id, name: model.name, current: true };
    });
  }

  async getSessionStatus(userId: string): Promise<SessionStatusInfo> {
    return this.enqueueForUser(userId, async () => {
      const entry = await this.getEntry(userId);
      const model = entry.session.model;
      if (!model) throw new Error("当前会话没有可用模型");
      return {
        model: { provider: model.provider, id: model.id, name: model.name, current: true },
        context: entry.session.getContextUsage(),
      };
    });
  }

  /** 串行释放当前会话；下一条消息会创建新会话 */
  async resetSession(userId: string): Promise<void> {
    await this.enqueueForUser(userId, async () => {
      const entry = this.cache.get(userId);
      if (entry) {
        entry.session.dispose();
        this.cache.delete(userId);
      }
    });
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await Promise.allSettled(this.userQueues.values());
    this.userQueues.clear();
    for (const entry of this.cache.values()) entry.session.dispose();
    this.cache.clear();
  }
}
