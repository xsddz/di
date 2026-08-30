/**
 * ChatService：会话创建、缓存与对话执行。
 *
 * 每用户一组 pi 实例级组件（SessionManager / ResourceLoader /
 * ModelRuntime / SettingsManager），家目录内隔离（docs/01-architecture.md）。
 * 会话缓存 30 分钟无访问自动 dispose。
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ConfigService } from "../config/config-service.js";
import type { UserSpace } from "../userspace/user-space.js";

const IDLE_MS = 30 * 60 * 1000;

interface CacheEntry {
  session: SessionLike;
  lastAccess: number;
}

/** 只依赖我们实际使用的 AgentSession 表面，避免类型耦合 */
interface SessionLike {
  prompt(text: string): Promise<void>;
  dispose(): void;
  messages: unknown[];
}

/** 从消息列表提取最后一条 assistant 消息的文本 */
export function extractAssistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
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
  /** 每用户独立的消息队列：同一会话严格串行，不同用户可并行 */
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

  private async createSession(userId: string): Promise<SessionLike> {
    const cwd = this.userSpace.workspace(userId);
    const agentDir = this.userSpace.agentDir(userId);

    const sessionManager = SessionManager.create(cwd, this.userSpace.sessionsDir(userId));
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const modelRuntime = await this.configService.createModelRuntime(userId);

    // 首次使用：若用户未设置默认模型，优先全局配置指定，否则取可用列表第一个
    if (!settingsManager.getDefaultModel()) {
      const configured = await this.configService.getGlobalDefaultModel();
      let chosen: { provider: string; id: string } | undefined = configured ?? undefined;
      if (!chosen) {
        const available = await modelRuntime.getAvailable();
        const first = available[0];
        if (first) chosen = { provider: first.provider, id: first.id };
      }
      if (chosen) {
        settingsManager.setDefaultModelAndProvider(chosen.provider, chosen.id);
        await settingsManager.flush();
      } else {
        throw new Error(
          "没有可用的模型：请在全局配置中添加 models.json 与 auth.json（管理员执行 admin model list 查看）",
        );
      }
    }

    const defaultProvider = settingsManager.getDefaultProvider();
    const defaultModelId = settingsManager.getDefaultModel();
    const selectedModel =
      defaultProvider && defaultModelId
        ? modelRuntime.getModel(defaultProvider, defaultModelId)
        : undefined;
    if (!selectedModel) {
      throw new Error(
        `默认模型不存在: ${defaultProvider ?? "(未设置)"}/${defaultModelId ?? "(未设置)"}`,
      );
    }

    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
    await loader.reload();

    const { session } = await createAgentSession({
      sessionManager,
      resourceLoader: loader,
      settingsManager,
      modelRuntime,
      // 自定义 provider 必须显式传入已解析模型，避免 SDK 自动选择回退为 unknown/unknown
      model: selectedModel,
    });
    return session as unknown as SessionLike;
  }

  async getSession(userId: string): Promise<SessionLike> {
    this.startSweeper();
    const cached = this.cache.get(userId);
    if (cached) {
      cached.lastAccess = Date.now();
      return cached.session;
    }
    await this.userSpace.ensureHome(userId);
    const session = await this.createSession(userId);
    this.cache.set(userId, { session, lastAccess: Date.now() });
    return session;
  }

  /**
   * 将任务加入用户专属队列。同一用户严格按消息到达顺序执行，
   * 避免对同一个 AgentSession 并发调用 prompt()。
   */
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

  /** 执行一轮对话，返回 assistant 回复文本；同用户请求自动排队 */
  async chat(userId: string, text: string): Promise<string> {
    return this.enqueueForUser(userId, async () => {
      const session = await this.getSession(userId);
      await session.prompt(text);
      return extractAssistantText(session.messages);
    });
  }

  /** 立即释放某用户的缓存会话（如 /new 后由调用方决定） */
  dropSession(userId: string): void {
    const entry = this.cache.get(userId);
    if (entry) {
      entry.session.dispose();
      this.cache.delete(userId);
    }
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    // 等待已入队任务完成后再释放会话，避免退出时中断持久化
    await Promise.allSettled(this.userQueues.values());
    this.userQueues.clear();
    for (const entry of this.cache.values()) entry.session.dispose();
    this.cache.clear();
  }
}
