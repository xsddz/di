import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { BaseUserAgentRuntime } from "../../ports/agent/base-agent-backend.js";
import { sealMigrationBundle, verifyMigrationBundle } from "../../domain/migration/migration-integrity.js";
import { backendError, BackendError } from "../../ports/agent/backend-error.js";
import type { AgentBackend, OpenUserRuntimeInput, UserAgentRuntime } from "../../ports/agent/agent-backend.js";
import { validateMigrationBundleShape, type AgentDataMigration, type AgentMigrationBundle, type AgentMigrationImportResult, type AgentMigrationPreflight } from "../../ports/agent/migration.js";
import type { ConversationScope } from "../../ports/platform/types.js";
import type {
  AbortResult,
  AgentBackendCapabilities,
  BackendImageInput,
  ChatReply,
  ModelInfo,
  SavedSessionInfo,
  SessionStatsInfo,
  SessionStatusInfo,
} from "../../ports/agent/types.js";

interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

interface StoredSession {
  version: 1;
  id: string;
  name?: string;
  modelId: string;
  created: number;
  modified: number;
  messages: StoredMessage[];
}

export interface OpenAICompatibleModel {
  id: string;
  name?: string;
  contextWindow?: number;
}

export interface OpenAICompatibleAgentBackendOptions {
  baseUrl: string;
  models: readonly OpenAICompatibleModel[];
  apiKey?: string;
  /** 部署方可按用户从 Secret Store 解析凭据；返回值不会持久化到 Backend session。 */
  resolveApiKey?: (userId: string) => string | undefined | Promise<string | undefined>;
  defaultModelId?: string;
  headers?: Readonly<Record<string, string>>;
  fetch?: typeof globalThis.fetch;
  maxPendingOperationsPerUser?: number;
}

interface RuntimeState {
  input: OpenUserRuntimeInput;
  runtime: OpenAICompatibleUserRuntime;
  session?: StoredSession;
  activeController?: AbortController;
  active: boolean;
  dirty: boolean;
  queue: Promise<void>;
  generation: number;
  pending: number;
}

const capabilities: AgentBackendCapabilities = {
  sessions: {
    persistent: true,
    newSession: true,
    naming: true,
    statistics: true,
    resume: true,
    tree: false,
    fork: false,
    import: false,
    export: [],
  },
  conversation: { streaming: true, abort: true, compaction: false, images: true, directShell: false },
  models: { selection: true, persistentDefault: false, thinking: false, scopedModels: false },
  authentication: [],
  settings: false,
  resources: { promptTemplates: false, skills: false, extensionCommands: false, reload: false },
};

function scopeKey(userId: string, scope?: ConversationScope): string {
  if (!scope) return userId;
  const digest = createHash("sha256").update(`${scope.kind}\0${scope.id}`).digest("hex").slice(0, 24);
  return `${userId}:${scope.kind}:${digest}`;
}

function scopeDirectory(agentDir: string, scope?: ConversationScope): string {
  const suffix = scope
    ? `${scope.kind}-${createHash("sha256").update(`${scope.kind}\0${scope.id}`).digest("hex").slice(0, 24)}`
    : "default";
  return resolve(agentDir, "backends", "openai-compatible", "sessions", suffix);
}

function sessionPath(input: OpenUserRuntimeInput, id: string): string {
  return resolve(scopeDirectory(input.agentDir, input.conversationScope), `${id}.json`);
}

function activePointerPath(input: OpenUserRuntimeInput): string {
  return resolve(scopeDirectory(input.agentDir, input.conversationScope), ".active-session.json");
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => undefined);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function parseSession(value: unknown): StoredSession | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Partial<StoredSession>;
  if (item.version !== 1 || typeof item.id !== "string" || typeof item.modelId !== "string") return undefined;
  if (typeof item.created !== "number" || typeof item.modified !== "number" || !Array.isArray(item.messages)) return undefined;
  if (!item.messages.every((message) =>
    message && typeof message === "object" &&
    ((message as StoredMessage).role === "user" || (message as StoredMessage).role === "assistant") &&
    typeof (message as StoredMessage).content === "string" && typeof (message as StoredMessage).timestamp === "number"
  )) return undefined;
  return item as StoredSession;
}

function normalizeHttpError(status: number, detail: string): BackendError {
  const message = detail ? `${status}: ${detail}` : `HTTP ${status}`;
  if (status === 401 || status === 403) return backendError("auth.required", message);
  if (status === 404 && /model/i.test(detail)) return backendError("model.not_found", message);
  if (status === 408 || status === 409 || status === 429 || status >= 500) {
    return backendError("backend.unavailable", message);
  }
  if (status === 400 || status === 405 || status === 406 || status === 422) {
    return backendError("backend.request_rejected", message);
  }
  return backendError("backend.unknown", message);
}

function normalizeFetchError(error: unknown, userAborted: boolean): BackendError {
  if (error instanceof BackendError) return error;
  if (userAborted) {
    return backendError("operation.aborted", "操作已取消。", error);
  }
  return backendError("backend.unavailable", "底层 Agent 服务暂时不可用。", error);
}

export class OpenAICompatibleAgentBackend implements AgentBackend, AgentDataMigration {
  readonly id = "openai-compatible";
  readonly capabilities = capabilities;
  private readonly states = new Map<string, RuntimeState>();
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly models: readonly OpenAICompatibleModel[];
  private readonly maxPending: number;
  private closed = false;

  constructor(private readonly options: OpenAICompatibleAgentBackendOptions) {
    if (!/^https?:\/\//.test(options.baseUrl)) throw new Error("OpenAI-compatible baseUrl 必须是 HTTP(S) URL。");
    if (options.models.length === 0 || options.models.some((model) => !model.id.trim())) {
      throw new Error("OpenAI-compatible Backend 至少需要一个有效模型。");
    }
    if (options.defaultModelId && !options.models.some((model) => model.id === options.defaultModelId)) {
      throw new Error("OpenAI-compatible 默认模型不在模型列表中。");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.models = [...options.models];
    this.maxPending = options.maxPendingOperationsPerUser ?? 8;
    if (!Number.isInteger(this.maxPending) || this.maxPending < 1 || this.maxPending > 100) {
      throw new Error("maxPendingOperationsPerUser 必须是 1 到 100 的整数。");
    }
  }

  async openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime> {
    if (this.closed) throw backendError("backend.unavailable", "Agent Backend 已关闭。");
    if (input.conversationScope && (!input.conversationScope.id.trim() || input.conversationScope.id.length > 512)) {
      throw backendError("runtime.invalidated", "Conversation scope ID 必须是 1 到 512 个字符。");
    }
    const key = scopeKey(input.userId, input.conversationScope);
    const current = this.states.get(key);
    if (current) {
      if (input.preferredDefaultModel !== undefined || input.freshSession !== undefined) {
        current.input = {
          ...current.input,
          ...(input.preferredDefaultModel !== undefined ? { preferredDefaultModel: input.preferredDefaultModel } : {}),
          ...(input.freshSession !== undefined ? { freshSession: input.freshSession } : {}),
        };
      }
      return current.runtime;
    }
    const runtime = new OpenAICompatibleUserRuntime(this, key, input);
    this.states.set(key, {
      input,
      runtime,
      active: false,
      dirty: false,
      queue: Promise.resolve(),
      generation: 0,
      pending: 0,
    });
    return runtime;
  }

  private state(key: string): RuntimeState {
    const state = this.states.get(key);
    if (!state || this.closed) throw backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。");
    return state;
  }

  private userPending(userId: string): number {
    let total = 0;
    for (const state of this.states.values()) if (state.input.userId === userId) total += state.pending;
    return total;
  }

  private enqueue<T>(key: string, operation: (state: RuntimeState) => Promise<T>): Promise<T> {
    const state = this.state(key);
    if (this.userPending(state.input.userId) >= this.maxPending) {
      return Promise.reject(backendError("operation.busy", `当前用户等待中的操作过多（上限 ${this.maxPending}）。`));
    }
    state.pending += 1;
    const generation = state.generation;
    const result = state.queue.catch(() => undefined).then(async () => {
      if (state.generation !== generation || this.closed) {
        throw backendError("operation.aborted", "请求已由 /abort 取消。");
      }
      return operation(state);
    });
    state.queue = result.then(() => undefined, () => undefined);
    void state.queue.then(() => { state.pending = Math.max(0, state.pending - 1); });
    return result;
  }

  private defaultModelId(preferredDefaultModel?: string): string {
    if (preferredDefaultModel) {
      const trimmed = preferredDefaultModel.trim();
      const slash = trimmed.indexOf("/");
      const candidate = slash > 0 && trimmed.slice(0, slash) === this.id ? trimmed.slice(slash + 1) : trimmed;
      if (this.models.some((model) => model.id === candidate)) return candidate;
    }
    return this.options.defaultModelId ?? this.models[0]!.id;
  }

  private resolveSessionModel(modelId: string): OpenAICompatibleModel {
    return this.models.find((item) => item.id === modelId) ?? this.model(this.defaultModelId());
  }

  private async readActivePointer(input: OpenUserRuntimeInput): Promise<string | undefined> {
    if (input.ephemeral || input.freshSession) return undefined;
    try {
      const parsed = JSON.parse(await readFile(activePointerPath(input), "utf8")) as { id?: unknown };
      return typeof parsed?.id === "string" && parsed.id.trim() ? parsed.id.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private async writeActivePointer(input: OpenUserRuntimeInput, sessionId: string): Promise<void> {
    if (input.ephemeral || input.freshSession) return;
    await atomicJson(activePointerPath(input), { id: sessionId });
  }

  private async loadSessionsFromInput(input: OpenUserRuntimeInput, inMemorySession?: StoredSession): Promise<StoredSession[]> {
    if (input.ephemeral) {
      return inMemorySession ? [inMemorySession] : [];
    }
    const directory = scopeDirectory(input.agentDir, input.conversationScope);
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      const sessions = await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith("."))
          .map(async (entry) => {
            try { return parseSession(JSON.parse(await readFile(resolve(directory, entry.name), "utf8"))); }
            catch { return undefined; }
          }),
      );
      return sessions
        .filter((session): session is StoredSession => session !== undefined)
        .sort((a, b) => b.modified - a.modified)
        .slice(0, 100);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  }

  private async loadSessions(state: RuntimeState): Promise<StoredSession[]> {
    return this.loadSessionsFromInput(state.input, state.session);
  }

  private async currentSession(state: RuntimeState): Promise<StoredSession> {
    if (state.dirty) {
      state.session = undefined;
      state.dirty = false;
    }
    if (state.session) return state.session;
    if (state.input.ephemeral || state.input.freshSession) {
      state.session = {
        version: 1,
        id: randomUUID(),
        modelId: this.defaultModelId(state.input.preferredDefaultModel),
        created: Date.now(),
        modified: Date.now(),
        messages: [],
      };
      await this.save(state);
      return state.session;
    }
    const sessions = (await this.loadSessions(state)).sort((a, b) => b.modified - a.modified);
    const activeId = await this.readActivePointer(state.input);
    const pointed = activeId ? sessions.find((item) => item.id === activeId) : undefined;
    state.session = pointed ?? sessions[0] ?? {
      version: 1,
      id: randomUUID(),
      modelId: this.defaultModelId(state.input.preferredDefaultModel),
      created: Date.now(),
      modified: Date.now(),
      messages: [],
    };
    if (!this.models.some((item) => item.id === state.session!.modelId)) {
      state.session.modelId = this.defaultModelId(state.input.preferredDefaultModel);
    }
    await this.save(state);
    return state.session;
  }

  private async save(state: RuntimeState): Promise<void> {
    if (!state.session || state.input.ephemeral) return;
    await atomicJson(sessionPath(state.input, state.session.id), state.session);
    await this.writeActivePointer(state.input, state.session.id);
  }

  private model(modelId: string): OpenAICompatibleModel {
    const model = this.models.find((item) => item.id === modelId);
    if (!model) throw backendError("model.not_found", `模型不存在：${modelId}`);
    return model;
  }

  private modelInfo(modelId: string, current = false): ModelInfo {
    const model = this.model(modelId);
    return { provider: this.id, id: model.id, name: model.name ?? model.id, current };
  }

  async chat(
    key: string,
    text: string,
    onProgress?: (text: string, meta?: import("../../ports/agent/types.js").ChatProgressMeta) => Promise<void>,
    images?: BackendImageInput[],
    _expandPromptTemplates = false,
  ): Promise<ChatReply> {
    return this.enqueue(key, async (state) => {
      const startGeneration = state.generation;
      state.active = true;
      let session: StoredSession;
      let model: OpenAICompatibleModel;
      let apiKey: string | undefined;
      try {
        session = await this.currentSession(state);
        model = this.resolveSessionModel(session.modelId);
        apiKey = await this.options.resolveApiKey?.(state.input.userId) ?? this.options.apiKey;
        if (state.generation !== startGeneration) {
          state.active = false;
          return {
            text: "",
            aborted: true,
            generatedAssistant: false,
            model: { provider: this.id, id: model.id },
            context: { tokens: null, contextWindow: model.contextWindow ?? 128_000, percent: null },
          };
        }
        if (!apiKey) throw backendError("auth.required", "当前操作缺少有效认证。");
      } catch (error) {
        state.active = false;
        if (state.dirty) {
          state.session = undefined;
          state.dirty = false;
        }
        throw error;
      }

      const controller = new AbortController();
      const timeoutSignal = AbortSignal.timeout(5 * 60 * 1000);
      const combinedSignal = AbortSignal.any([controller.signal, timeoutSignal]);
      state.activeController = controller;
      const prior = session.messages.map((message) => ({ role: message.role, content: message.content }));
      const userMessage: StoredMessage = { role: "user", content: text, timestamp: Date.now() };
      let answer = "";
      try {
        const content = images?.length
          ? [{ type: "text", text }, ...images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } }))]
          : text;
        const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            ...this.options.headers,
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ model: model.id, stream: true, messages: [...prior, { role: "user", content }] }),
          redirect: "error",
          signal: combinedSignal,
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw normalizeHttpError(response.status, detail);
        }
        if (!response.body) throw backendError("backend.unavailable", "底层 Agent 未返回流式正文。");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let progress = Promise.resolve();
        let streamDone = false;
        const processFrame = (frame: string) => {
          for (const line of frame.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            let parsed: { choices?: Array<{ delta?: { content?: string } }> };
            try { parsed = JSON.parse(data) as typeof parsed; }
            catch { continue; }
            const delta = parsed.choices?.[0]?.delta?.content;
            if (!delta) continue;
            answer += delta;
            if (onProgress) {
              const snapshot = answer;
              progress = progress
                .then(() => onProgress(snapshot, { stage: "responding", label: "生成中" }))
                .catch(() => undefined);
            }
          }
        };
        try {
          for (;;) {
            const { value, done } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? "";
            for (const frame of frames) processFrame(frame);
            if (done) {
              if (buffer.trim()) processFrame(buffer);
              streamDone = true;
              break;
            }
          }
        } finally {
          if (!streamDone) await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
        await progress;
        session.messages.push(userMessage, { role: "assistant", content: answer, timestamp: Date.now() });
        session.modified = Date.now();
        await this.save(state);
        return {
          text: answer,
          aborted: false,
          generatedAssistant: true,
          model: { provider: this.id, id: model.id },
          context: {
            tokens: null,
            contextWindow: model.contextWindow ?? 128_000,
            percent: null,
          },
        };
      } catch (error) {
        const normalized = normalizeFetchError(error, controller.signal.aborted);
        if (normalized.code === "operation.aborted") {
          if (answer) {
            session.messages.push(userMessage, { role: "assistant", content: answer, timestamp: Date.now() });
            session.modified = Date.now();
            await this.save(state);
          }
          return {
            text: answer,
            aborted: true,
            generatedAssistant: Boolean(answer),
            model: { provider: this.id, id: model.id },
            context: { tokens: null, contextWindow: model.contextWindow ?? 128_000, percent: null },
          };
        }
        throw normalized;
      } finally {
        if (state.activeController === controller) state.activeController = undefined;
        state.active = false;
        if (state.dirty) {
          state.session = undefined;
          state.dirty = false;
        }
      }
    });
  }

  async abort(key: string): Promise<AbortResult> {
    const state = this.state(key);
    const hadQueue = state.pending > (state.active ? 1 : 0);
    state.generation += 1;
    state.activeController?.abort();
    return { aborted: state.active, clearedQueuedRequests: hadQueue };
  }

  async listModels(key: string): Promise<ModelInfo[]> {
    return this.enqueue(key, async (state) => {
      const current = (await this.currentSession(state)).modelId;
      return this.models.map((model) => this.modelInfo(model.id, model.id === current));
    });
  }

  async switchModel(key: string, provider: string, modelId: string, _persist = false): Promise<ModelInfo> {
    return this.enqueue(key, async (state) => {
      if (provider !== this.id) throw backendError("model.not_found", `供应商不存在：${provider}`);
      this.model(modelId);
      const session = await this.currentSession(state);
      session.modelId = modelId;
      session.modified = Date.now();
      await this.save(state);
      return this.modelInfo(modelId, true);
    });
  }

  async stats(key: string): Promise<SessionStatsInfo> {
    return this.enqueue(key, async (state) => {
      const session = await this.currentSession(state);
      const userMessages = session.messages.filter((message) => message.role === "user").length;
      const assistantMessages = session.messages.length - userMessages;
      return {
        sessionFile: state.input.ephemeral ? undefined : sessionPath(state.input, session.id),
        sessionId: session.id,
        sessionName: session.name,
        userMessages,
        assistantMessages,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: session.messages.length,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
        contextUsage: { tokens: null, contextWindow: this.resolveSessionModel(session.modelId).contextWindow ?? 128_000, percent: null },
      };
    });
  }

  async listSessions(key: string): Promise<SavedSessionInfo[]> {
    return this.enqueue(key, async (state) => {
      const current = (await this.currentSession(state)).id;
      return (await this.loadSessions(state)).sort((a, b) => b.modified - a.modified).map((session) => ({
        id: session.id,
        path: state.input.ephemeral ? "" : sessionPath(state.input, session.id),
        name: session.name,
        firstMessage: session.messages.find((message) => message.role === "user")?.content ?? "",
        messageCount: session.messages.length,
        created: new Date(session.created),
        modified: new Date(session.modified),
        current: session.id === current,
      }));
    });
  }

  async setName(key: string, name: string): Promise<string> {
    return this.enqueue(key, async (state) => {
      const session = await this.currentSession(state);
      session.name = name;
      session.modified = Date.now();
      await this.save(state);
      return name;
    });
  }

  async getName(key: string): Promise<string | undefined> {
    return this.enqueue(key, async (state) => (await this.currentSession(state)).name);
  }

  async reset(key: string): Promise<void> {
    await this.enqueue(key, async (state) => {
      const current = await this.currentSession(state);
      state.session = {
        version: 1,
        id: randomUUID(),
        modelId: current.modelId,
        created: Date.now(),
        modified: Date.now(),
        messages: [],
      };
      await this.save(state);
    });
  }

  async resume(key: string, sessionId: string): Promise<SessionStatusInfo> {
    return this.enqueue(key, async (state) => {
      const selected = (await this.loadSessions(state)).find((session) => session.id === sessionId);
      if (!selected) throw backendError("session.not_found", "会话不存在或不属于当前范围。");
      const resolvedModel = this.resolveSessionModel(selected.modelId);
      if (selected.modelId !== resolvedModel.id) {
        selected.modelId = resolvedModel.id;
      }
      state.session = selected;
      await this.writeActivePointer(state.input, selected.id);
      return {
        id: selected.id,
        file: state.input.ephemeral ? undefined : sessionPath(state.input, selected.id),
        name: selected.name,
        model: this.modelInfo(resolvedModel.id, true),
        context: { tokens: null, contextWindow: resolvedModel.contextWindow ?? 128_000, percent: null },
      };
    });
  }

  async invalidate(key: string): Promise<void> {
    const state = this.state(key);
    if (state.active || state.pending > 0) {
      state.dirty = true;
    } else {
      state.session = undefined;
      state.dirty = false;
    }
  }

  async release(key: string, runtime: OpenAICompatibleUserRuntime): Promise<void> {
    const state = this.states.get(key);
    if (state?.runtime !== runtime) return;
    state.generation += 1;
    state.activeController?.abort();
    this.states.delete(key);
    await state.queue.catch(() => undefined);
  }

  async exportSessions(input: OpenUserRuntimeInput): Promise<AgentMigrationBundle> {
    const existing = this.states.get(scopeKey(input.userId, input.conversationScope));
    const sessions = await this.loadSessionsFromInput(input, existing?.session);
    return sealMigrationBundle({
      format: "di.agent-migration",
      version: 1,
      sourceBackendId: this.id,
      userId: input.userId,
      conversationScope: input.conversationScope,
      exportedAt: Date.now(),
      sessions: sessions.map((session) => ({
        sourceSessionId: session.id,
        name: session.name,
        model: { provider: this.id, id: session.modelId },
        created: session.created,
        modified: session.modified,
        messages: session.messages.map((message) => ({ role: message.role, text: message.content, timestamp: message.timestamp })),
        warnings: [],
      })),
      warnings: ["迁移包不包含 API Key、Provider 配置或其他秘密。"],
    });
  }

  async preflightImport(input: OpenUserRuntimeInput, bundle: AgentMigrationBundle): Promise<AgentMigrationPreflight> {
    const unsupported: string[] = [];
    const warnings = [...bundle.warnings];
    if (bundle.format !== "di.agent-migration" || bundle.version !== 1) unsupported.push("migration-format");
    if (!verifyMigrationBundle(bundle)) unsupported.push("integrity");
    unsupported.push(...validateMigrationBundleShape(bundle));
    if (bundle.userId !== input.userId) unsupported.push("user-mismatch");
    if (JSON.stringify(bundle.conversationScope) !== JSON.stringify(input.conversationScope)) unsupported.push("scope-mismatch");
    for (const session of bundle.sessions) {
      if (session.model && !this.models.some((model) => model.id === session.model!.id)) {
        warnings.push(`模型 ${session.model.provider}/${session.model.id} 不可用，将使用 ${this.defaultModelId()}。`);
      }
      warnings.push(...session.warnings);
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
    if (!preflight.compatible) {
      throw backendError("session.incompatible", `迁移包不兼容：${preflight.unsupported.join(", ")}`);
    }
    const targetIds: string[] = [];
    const targetPaths: string[] = [];
    try {
      for (const source of bundle.sessions) {
        const session: StoredSession = {
        version: 1,
        id: randomUUID(),
        name: source.name,
        modelId: source.model && this.models.some((model) => model.id === source.model!.id)
          ? source.model.id
          : this.defaultModelId(),
        created: source.created,
        modified: source.modified,
        messages: source.messages.map((message) => ({ role: message.role, content: message.text, timestamp: message.timestamp })),
      };
        const path = sessionPath(input, session.id);
        await atomicJson(path, session);
        targetIds.push(session.id);
        targetPaths.push(path);
      }
    } catch (error) {
      await Promise.all(targetPaths.map((path) => rm(path, { force: true })));
      throw error;
    }
    const state = this.states.get(scopeKey(input.userId, input.conversationScope));
    if (state) {
      if (state.active || state.pending > 0) state.dirty = true;
      else state.session = undefined;
    }
    return {
      importedSessions: targetIds.length,
      importedMessages: preflight.messages,
      sessionIds: targetIds,
      warnings: preflight.warnings,
    };
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const states = [...this.states.values()];
    this.states.clear();
    for (const state of states) {
      state.generation += 1;
      state.activeController?.abort();
      state.runtime.invalidateFromBackend();
    }
    await Promise.allSettled(states.map((state) => state.queue));
  }
}

class OpenAICompatibleUserRuntime extends BaseUserAgentRuntime {
  constructor(
    private readonly backend: OpenAICompatibleAgentBackend,
    private readonly key: string,
    input: OpenUserRuntimeInput,
  ) {
    super(input.userId, backend.id, backend.capabilities, input.conversationScope);
  }

  private active(): void {
    if (this.isDisposed) throw backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。");
  }

  invalidateFromBackend(): void { this.markDisposed(); }
  chat(
    text: string,
    onProgress?: (text: string, meta?: import("../../ports/agent/types.js").ChatProgressMeta) => Promise<void>,
    images?: BackendImageInput[],
    expandPromptTemplates = false,
  ): Promise<ChatReply> {
    this.active();
    return this.backend.chat(this.key, text, onProgress, images, expandPromptTemplates);
  }
  abort(): Promise<AbortResult> { this.active(); return this.backend.abort(this.key); }
  compact(): ReturnType<BaseUserAgentRuntime["compact"]> { this.active(); return super.compact(); }
  listModels(): Promise<ModelInfo[]> { this.active(); return this.backend.listModels(this.key); }
  switchModel(provider: string, modelId: string, persist = false): Promise<ModelInfo> {
    this.active();
    return this.backend.switchModel(this.key, provider, modelId, persist);
  }
  getSessionStats(): Promise<SessionStatsInfo> { this.active(); return this.backend.stats(this.key); }
  listSessions(): Promise<SavedSessionInfo[]> { this.active(); return this.backend.listSessions(this.key); }
  getSessionName(): Promise<string | undefined> { this.active(); return this.backend.getName(this.key); }
  setSessionName(name: string): Promise<string> { this.active(); return this.backend.setName(this.key, name); }
  resumeSession(sessionId: string): Promise<SessionStatusInfo> { this.active(); return this.backend.resume(this.key, sessionId); }
  resetSession(): Promise<void> { this.active(); return this.backend.reset(this.key); }
  invalidate(): Promise<void> { this.active(); return this.backend.invalidate(this.key); }
  async dispose(): Promise<void> {
    if (this.isDisposed) return;
    this.markDisposed();
    await this.backend.release(this.key, this);
  }
}
