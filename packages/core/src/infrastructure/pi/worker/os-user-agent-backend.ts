/**
 * OsUserAgentBackend：控制面侧的多进程（Linux OS 用户）隔离 Agent Backend。
 *
 * 为每个活跃用户按需拉起独立的 `di _worker` 子进程（Linux 下经 setpriv 降权至目标 UID/GID，
 * 清空附加组并启用 --no-new-privs），并统一实现：
 * - AgentBackend + UserAgentRuntime（完整 pi 能力，经 NDJSON RPC 转发）
 * - RuntimeAdministration（查看/中止/销毁隔离 Worker 进程组）
 * - UserSpaceDriver（确保家目录创建、附件写入与文件交付读取均以目标用户 UID 执行）
 * - ProviderManagement（个人供应商读写同样在目标用户 UID 内执行）
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import type { FileDeliveryService } from "../../../domain/delivery/file-delivery-service.js";
import type { IdentityService, OsUserBinding } from "../../../domain/identity/identity-service.js";
import type {
  ListWorkspaceFilesOptions,
  TemplateFilePayload,
  UserSpace,
  UserSpaceDriver,
  WorkspaceFileContent,
  WorkspaceFileEntry,
} from "../../../domain/userspace/user-space.js";
import type {
  ActiveRuntimeInfo,
  RuntimeAbortInfo,
  RuntimeAdministration,
} from "../../../ports/administration/runtime-administration.js";
import type {
  AgentBackend,
  OpenUserRuntimeInput,
  UserAgentRuntime,
} from "../../../ports/agent/agent-backend.js";
import { backendError } from "../../../ports/agent/backend-error.js";
import type {
  AbortResult,
  AgentBackendCapabilities,
  BackendAuthEvent,
  BackendAuthPrompt,
  BackendImageInput,
  ChatProgressMeta,
  ChatReply,
  CompactResultInfo,
  DirectShellResult,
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
  StoredCredentialInfo,
  ThinkingInfo,
  ThinkingLevel,
  TreeNavigateResultInfo,
  TreePointInfo,
} from "../../../ports/agent/types.js";
import type { ChannelInstanceProfile, ConversationScope } from "../../../ports/platform/types.js";
import type {
  BrowserActInput,
  BrowserConfig,
  BrowserEvalOptions,
  BrowserOpenOptions,
  BrowserPort,
  BrowserScreenshotOptions,
  BrowserSnapshotOptions,
} from "../../../ports/browser/browser.js";
import type {
  ProviderDraft,
  ProviderInfo,
  ProviderManagement,
  ProviderManagementCapabilities,
  ProviderProtocolChoice,
} from "../../../ports/provider/provider-management.js";
import type { LinuxUserProvisioner } from "../../isolation/linux-user-provisioner.js";
import type { GlobalProviderProxy } from "../config/global-provider-proxy.js";
import type { PiConfigService } from "../config/pi-config-service.js";
import {
  createNdjsonParser,
  deserializeError,
  serializeError,
  type WorkerWireMessage,
} from "./worker-protocol.js";

export interface WorkerSpawnSpec {
  command: string;
  args: string[];
  homeDir: string;
  env: Record<string, string>;
  detached?: boolean;
}

export type WorkerSpawnResolver = (userId: string) => Promise<WorkerSpawnSpec>;

export interface OsUserAgentBackendOptions {
  userSpace: UserSpace;
  configService: PiConfigService;
  fileDelivery: FileDeliveryService;
  proxy: GlobalProviderProxy;
  resolveWorkerSpawn: WorkerSpawnResolver;
  sessionMode?: "persistent" | "memory";
  maxPendingOperationsPerUser?: number;
  idleWorkerTimeoutMs?: number;
  browserConfig?: BrowserConfig;
  controlPlaneBrowser?: BrowserPort;
  onWorkerLog?: (userId: string, line: string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onEvent?: (event: string, payload: unknown) => void;
  onCallback?: (callback: string, payload: unknown) => Promise<unknown>;
}

interface WorkerProcessHandle {
  userId: string;
  homeDir: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  detached: boolean;
  globalConfigVersion: string;
  lastAccess: number;
  activeCalls: number;
  closed: boolean;
  pending: Map<string, PendingRpc>;
}

const DEFAULT_SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const CONTROL_RPC_TIMEOUT_MS = 5_000;
const MAX_WORKSPACE_READ_BYTES = 20 * 1024 * 1024;

/**
 * 构建 Linux 生产降权执行器：通过 LinuxUserProvisioner 创建/解析目标 OS 用户，
 * 并以 setpriv (--reuid/--regid/--clear-groups/--no-new-privs) 剥离 root 权限与附加组。
 */
export function createLinuxSetprivSpawnResolver(options: {
  provisioner: LinuxUserProvisioner;
  identity: IdentityService;
  execArgs: string[];
  shell: string;
  onProvisioned?: (userId: string, binding: OsUserBinding) => void;
}): WorkerSpawnResolver {
  return async (userId: string): Promise<WorkerSpawnSpec> => {
    const binding = await options.provisioner.ensureProvisioned(userId, options.identity);
    options.onProvisioned?.(userId, binding);
    const [execBin, ...execRest] = options.execArgs;
    if (!execBin) throw new Error("缺少 di 可执行文件路径，无法拉起隔离 Worker。");
    return {
      command: "setpriv",
      args: [
        `--reuid=${binding.uid}`,
        `--regid=${binding.gid}`,
        "--clear-groups",
        "--no-new-privs",
        "--",
        execBin,
        ...execRest,
        "_worker",
        "--expect-uid",
        String(binding.uid),
        "--expect-gid",
        String(binding.gid),
      ],
      homeDir: binding.homeDir,
      detached: true,
      env: {
        HOME: binding.homeDir,
        USER: binding.username,
        LOGNAME: binding.username,
        SHELL: options.shell,
        PATH: DEFAULT_SAFE_PATH,
        LANG: process.env.LANG || "C.UTF-8",
        TERM: "xterm-256color",
      },
    };
  };
}

/**
 * 构建跨平台非特权子进程执行器（用于 macOS / CI 自动化验证多进程 IPC 与零密钥代理）。
 */
export function createSubprocessWorkerSpawnResolver(options: {
  userSpace: UserSpace;
  execArgs: string[];
}): WorkerSpawnResolver {
  return async (userId: string): Promise<WorkerSpawnSpec> => {
    const [execBin, ...execRest] = options.execArgs;
    if (!execBin) throw new Error("缺少 di 可执行文件路径。");
    const homeDir = options.userSpace.home(userId);
    await mkdir(homeDir, { recursive: true });
    return {
      command: execBin,
      args: [...execRest, "_worker"],
      homeDir,
      detached: process.platform !== "win32",
      env: {
        HOME: homeDir,
        PATH: process.env.PATH || DEFAULT_SAFE_PATH,
        LANG: process.env.LANG || "C.UTF-8",
        TERM: "xterm-256color",
      },
    };
  };
}

function killProcessTree(child: ChildProcessByStdio<Writable, Readable, Readable>, detached: boolean, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (detached && process.platform !== "win32") {
      process.kill(-pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    // 进程可能已退出
  }
}

class RemoteUserAgentRuntime implements UserAgentRuntime {
  readonly backendId = "pi";
  private disposed = false;

  constructor(
    private readonly backend: OsUserAgentBackend,
    readonly userId: string,
    readonly runtimeKey: string,
    readonly conversationScope: ConversationScope | undefined,
    private preferredDefaultModel: string | undefined,
    private readonly ephemeral?: boolean,
    private freshSession?: boolean,
    private browserEnabled?: boolean,
  ) {}

  get capabilities(): AgentBackendCapabilities {
    return this.backend.capabilities;
  }

  setPreferredDefaultModel(model?: string): void {
    this.preferredDefaultModel = model;
  }

  setFreshSession(freshSession?: boolean): void {
    this.freshSession = freshSession;
  }

  setBrowserEnabled(browserEnabled?: boolean): void {
    this.browserEnabled = browserEnabled;
  }

  invalidateFromBackend(): void {
    this.disposed = true;
  }

  private assertActive(): void {
    if (this.disposed) throw backendError("runtime.invalidated", "当前用户 runtime handle 已失效，请重新打开。");
  }

  private call<T>(
    method: string,
    params: Record<string, unknown> = {},
    hooks?: {
      onEvent?: (event: string, payload: unknown) => void;
      onCallback?: (callback: string, payload: unknown) => Promise<unknown>;
    },
  ): Promise<T> {
    this.assertActive();
    return this.backend.callWorker<T>(
      this.userId,
      method,
      {
        ...params,
        ...(this.conversationScope ? { scope: this.conversationScope } : {}),
        ...(this.preferredDefaultModel ? { preferredDefaultModel: this.preferredDefaultModel } : {}),
        ...(this.ephemeral ? { ephemeral: true } : {}),
        ...(this.freshSession ? { freshSession: true } : {}),
        ...(this.browserEnabled !== undefined ? { browserEnabled: this.browserEnabled } : {}),
      },
      hooks,
    );
  }

  async invalidate(): Promise<void> {
    this.assertActive();
    await this.call("runtime.invalidate");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.backend.releaseRuntimeHandle(this.runtimeKey, this);
  }

  async chat(
    text: string,
    onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>,
    images?: BackendImageInput[],
    expandPromptTemplates = false,
  ): Promise<ChatReply> {
    let progressChain = Promise.resolve();
    let reply: ChatReply;
    try {
      reply = await this.call<ChatReply>(
        "runtime.chat",
        {
          text,
          withProgress: Boolean(onProgress),
          ...(images?.length ? { images } : {}),
          expandPromptTemplates,
        },
        {
          ...(onProgress
            ? {
                onEvent: (event: string, payload: unknown) => {
                  if (event !== "progress") return;
                  const data = payload as { text?: string; meta?: ChatProgressMeta } | undefined;
                  if (data?.text) {
                    progressChain = progressChain.then(() => onProgress(data.text!, data.meta)).catch(() => undefined);
                  }
                },
              }
            : {}),
          onCallback: async (callback: string, payload: unknown) => {
            if (callback === "browser.call") {
              return this.backend.handleControlPlaneBrowserCall(this.userId, payload);
            }
            throw new Error(`未支持的聊天回调：${callback}`);
          },
        },
      );
    } finally {
      await progressChain;
    }
    if (reply.fileDelivery) {
      // 在控制面注册权威一次性确认提案（经 UserSpaceDriver 在目标用户 UID 内安全校验与读取）
      reply.fileDelivery = await this.backend.registerControlPlaneDeliveryProposal(
        this.userId,
        reply.fileDelivery.relativePath,
      );
    }
    return reply;
  }

  async executeShell(
    command: string,
    excludeFromContext: boolean,
    onProgress?: (text: string) => Promise<void>,
  ): Promise<DirectShellResult> {
    let progressChain = Promise.resolve();
    try {
      return await this.call<DirectShellResult>(
        "runtime.executeShell",
        { command, excludeFromContext, withProgress: Boolean(onProgress) },
        onProgress
          ? {
              onEvent: (event, payload) => {
                if (event !== "progress") return;
                const chunk = (payload as { text?: string } | undefined)?.text;
                if (chunk !== undefined) {
                  progressChain = progressChain.then(() => onProgress(chunk)).catch(() => undefined);
                }
              },
            }
          : undefined,
      );
    } finally {
      await progressChain;
    }
  }

  abort(): Promise<AbortResult> {
    this.assertActive();
    return this.backend.abortRunningRuntime(this.userId, this.conversationScope);
  }

  compact(instructions?: string): Promise<CompactResultInfo> {
    return this.call("runtime.compact", { instructions });
  }

  getThinking(): Promise<ThinkingInfo> {
    return this.call("runtime.getThinking");
  }

  setThinking(level: ThinkingLevel, persist?: boolean): Promise<ThinkingInfo> {
    return this.call("runtime.setThinking", { level, persist });
  }

  getModelScope(): Promise<ModelScopeInfo> {
    return this.call("runtime.getModelScope");
  }

  toggleScopedModel(provider: string, modelId: string): Promise<ModelScopeInfo> {
    return this.call("runtime.toggleScopedModel", { provider, modelId });
  }

  setModelScope(modelRefs: string[], persist: boolean): Promise<ModelScopeInfo> {
    return this.call("runtime.setModelScope", { modelRefs, persist });
  }

  saveModelScope(): Promise<ModelScopeInfo> {
    return this.call("runtime.saveModelScope");
  }

  resetModelScope(persist: boolean): Promise<ModelScopeInfo> {
    return this.call("runtime.resetModelScope", { persist });
  }

  listModels(): Promise<ModelInfo[]> {
    return this.call("runtime.listModels");
  }

  switchModel(provider: string, modelId: string, persist?: boolean): Promise<ModelInfo> {
    return this.call("runtime.switchModel", { provider, modelId, persist });
  }

  listLoginMethods(): Promise<LoginMethodInfo[]> {
    return this.call("runtime.listLoginMethods");
  }

  async login(
    providerId: string,
    type: "api_key" | "oauth",
    prompt: (request: BackendAuthPrompt) => Promise<string>,
    notify: (event: BackendAuthEvent) => Promise<void>,
  ): Promise<LoginMethodInfo> {
    let notifyChain = Promise.resolve();
    try {
      return await this.call<LoginMethodInfo>(
        "runtime.login",
        { providerId, type },
        {
          onEvent: (event, payload) => {
            if (event !== "auth.event") return;
            notifyChain = notifyChain.then(() => notify(payload as BackendAuthEvent)).catch(() => undefined);
          },
          onCallback: async (callback, payload) => {
            if (callback !== "auth.prompt") throw new Error(`未知的 Worker 回调: ${callback}`);
            return prompt(payload as BackendAuthPrompt);
          },
        },
      );
    } finally {
      await notifyChain;
    }
  }

  listStoredCredentials(): Promise<StoredCredentialInfo[]> {
    return this.call("runtime.listStoredCredentials");
  }

  logout(providerId: string): Promise<StoredCredentialInfo> {
    return this.call("runtime.logout", { providerId });
  }

  getSafeSettings(): Promise<SafeSettingsInfo> {
    return this.call("runtime.getSafeSettings");
  }

  setSafeSetting(key: SafeSettingKey, enabled: boolean): Promise<SafeSettingsInfo> {
    return this.call("runtime.setSafeSetting", { key, enabled });
  }

  listResourceCommands(): Promise<ResourceCommandInfo[]> {
    return this.call("runtime.listResourceCommands");
  }

  hasResourceCommand(name: string): Promise<boolean> {
    return this.call("runtime.hasResourceCommand", { name });
  }

  async reload(): Promise<void> {
    await this.call("runtime.reload");
  }

  getSessionStats(): Promise<SessionStatsInfo> {
    return this.call("runtime.getSessionStats");
  }

  async listSessions(): Promise<SavedSessionInfo[]> {
    const raw = await this.call<Array<Omit<SavedSessionInfo, "created" | "modified"> & { created: string; modified: string }>>(
      "runtime.listSessions",
    );
    return raw.map((item) => ({
      ...item,
      created: new Date(item.created),
      modified: new Date(item.modified),
    }));
  }

  getSessionName(): Promise<string | undefined> {
    return this.call("runtime.getSessionName");
  }

  setSessionName(name: string): Promise<string> {
    return this.call("runtime.setSessionName", { name });
  }

  listForkPoints(): Promise<ForkPointInfo[]> {
    return this.call("runtime.listForkPoints");
  }

  forkSession(entryId: string): Promise<ForkResultInfo> {
    return this.call("runtime.forkSession", { entryId });
  }

  cloneSession(): Promise<SessionStatusInfo> {
    return this.call("runtime.cloneSession");
  }

  getBranchSummarySkipPrompt(): Promise<boolean> {
    return this.call("runtime.getBranchSummarySkipPrompt");
  }

  listTreePoints(): Promise<TreePointInfo[]> {
    return this.call("runtime.listTreePoints");
  }

  navigateTree(entryId: string, options?: { summarize?: boolean; customInstructions?: string }): Promise<TreeNavigateResultInfo> {
    return this.call("runtime.navigateTree", { entryId, options });
  }

  exportSession(outputPath: string, format: "html" | "jsonl"): Promise<ExportResultInfo> {
    return this.call("runtime.exportSession", { outputPath, format });
  }

  importSession(inputPath: string): Promise<SessionStatusInfo> {
    return this.call("runtime.importSession", { inputPath });
  }

  resumeSession(sessionId: string): Promise<SessionStatusInfo> {
    return this.call("runtime.resumeSession", { sessionId });
  }

  async resetSession(): Promise<void> {
    await this.call("runtime.resetSession");
  }
}

export class OsUserAgentBackend implements AgentBackend, RuntimeAdministration, UserSpaceDriver {
  readonly id = "pi";
  readonly capabilities: AgentBackendCapabilities;
  private readonly sessionMode: "persistent" | "memory";
  private readonly maxPendingOperationsPerUser: number;
  private readonly idleWorkerTimeoutMs: number;
  private readonly workers = new Map<string, WorkerProcessHandle>();
  private readonly startingWorkers = new Map<string, Promise<WorkerProcessHandle>>();
  private readonly workerGenerations = new Map<string, number>();
  private readonly runtimeHandles = new Map<string, RemoteUserAgentRuntime>();
  private readonly knownHomeDirs = new Map<string, string>();
  private closed = false;
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: OsUserAgentBackendOptions) {
    this.sessionMode = options.sessionMode ?? "persistent";
    this.maxPendingOperationsPerUser = Math.max(1, options.maxPendingOperationsPerUser ?? 8);
    this.idleWorkerTimeoutMs = Math.max(60_000, options.idleWorkerTimeoutMs ?? 30 * 60 * 1000);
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
      conversation: { streaming: true, abort: true, compaction: true, images: true, directShell: true, browser: true },
      models: { selection: true, persistentDefault: true, thinking: true, scopedModels: true },
      authentication: ["oauth", "device_code", "api_key", "ambient"] as const,
      settings: true,
      resources: { promptTemplates: true, skills: true, extensionCommands: true, reload: true },
    };
  }

  /** 返回独立 ProviderManagement 视图，避免与 AgentBackend.capabilities 类型冲突。 */
  asProviderManagement(): ProviderManagement {
    const self = this;
    const providerCaps: ProviderManagementCapabilities = {
      list: true,
      customProviders: true,
      builtInOverrides: true,
      discovery: true,
    };
    return {
      id: "pi",
      capabilities: providerCaps,
      list: (userId) => self.list(userId),
      get: (userId, providerId) => self.get(userId, providerId),
      prepareAuto: (userId, operation, providerId, baseUrl, requestedModelIds) =>
        self.prepareAuto(userId, operation, providerId, baseUrl, requestedModelIds),
      chooseProtocol: (userId, token, protocol) => self.chooseProtocol(userId, token, protocol),
      commit: (userId, token) => self.commit(userId, token),
      cancel: (userId, token) => self.cancel(userId, token),
      remove: (userId, providerId) => self.remove(userId, providerId),
      reset: (userId, providerId) => self.reset(userId, providerId),
    };
  }

  /** 供 UserSpace 同步查询已知的 OS 用户家目录。 */
  getKnownHomeDir(userId: string): string | undefined {
    return this.knownHomeDirs.get(userId);
  }

  private runtimeKey(userId: string, scope?: ConversationScope): string {
    if (!scope) return userId;
    const digest = createHash("sha256").update(`${scope.kind}\0${scope.id}`).digest("hex").slice(0, 24);
    return `${userId}:${scope.kind}:${digest}`;
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [userId, handle] of this.workers) {
        if (handle.activeCalls === 0 && now - handle.lastAccess > this.idleWorkerTimeoutMs) {
          void this.terminateWorker(userId, true);
        }
      }
    }, 60_000);
    this.sweeper.unref?.();
  }

  private async ensureWorker(userId: string): Promise<WorkerProcessHandle> {
    if (this.closed) {
      throw backendError("backend.unavailable", "Agent Backend 已关闭。");
    }
    this.startSweeper();
    const existing = this.workers.get(userId);
    if (existing && !existing.closed) {
      existing.lastAccess = Date.now();
      await this.syncGlobalConfigIfChanged(existing);
      return existing;
    }

    const starting = this.startingWorkers.get(userId);
    if (starting) return starting;

    const startGeneration = this.workerGenerations.get(userId) ?? 0;
    const promise = this.spawnAndInitWorker(userId, startGeneration).finally(() => {
      if (this.startingWorkers.get(userId) === promise) {
        this.startingWorkers.delete(userId);
      }
    });
    this.startingWorkers.set(userId, promise);
    return promise;
  }

  private async spawnAndInitWorker(userId: string, startGeneration: number): Promise<WorkerProcessHandle> {
    const isSuperseded = () => this.closed || (this.workerGenerations.get(userId) ?? 0) !== startGeneration;
    const spec = await this.options.resolveWorkerSpawn(userId);
    if (isSuperseded()) {
      throw backendError("runtime.invalidated", "用户隔离 Worker 启动已被取消。");
    }
    this.knownHomeDirs.set(userId, spec.homeDir);

    const snapshot = await this.options.proxy.buildWorkerSnapshot(userId);
    if (isSuperseded()) {
      if (!this.workers.has(userId)) {
        this.options.proxy.revokeUser(userId);
        this.knownHomeDirs.delete(userId);
      }
      throw backendError("runtime.invalidated", "用户隔离 Worker 启动已被取消。");
    }
    const detached = spec.detached ?? false;
    const child = spawn(spec.command, spec.args, {
      cwd: spec.homeDir,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached,
    });

    const handle: WorkerProcessHandle = {
      userId,
      homeDir: spec.homeDir,
      child,
      detached,
      globalConfigVersion: snapshot.version,
      lastAccess: Date.now(),
      activeCalls: 0,
      closed: false,
      pending: new Map(),
    };

    const stderrChunks: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        stderrChunks.push(trimmed);
        if (stderrChunks.length > 20) stderrChunks.shift();
        this.options.onWorkerLog?.(userId, trimmed);
      }
    });

    const rejectAllPending = (err: Error) => {
      for (const req of handle.pending.values()) {
        req.reject(err);
      }
      handle.pending.clear();
    };

    const sendRaw = (message: WorkerWireMessage): void => {
      if (handle.closed || !child.stdin.writable) return;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch (error) {
        this.options.onWorkerLog?.(userId, `[ipc-stdin-error] ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    child.stdin.on("error", (error) => {
      this.options.onWorkerLog?.(userId, `[ipc-stdin-error] ${error.message}`);
    });

    const parser = createNdjsonParser(
      (msg) => {
        if (msg.kind === "res") {
          const req = handle.pending.get(msg.id);
          if (!req) return;
          handle.pending.delete(msg.id);
          if (msg.ok === true) req.resolve(msg.result);
          else req.reject(deserializeError(msg.error ?? { message: "Worker 返回了格式无效的响应。" }));
          return;
        }
        if (msg.kind === "event") {
          const req = handle.pending.get(msg.requestId);
          req?.onEvent?.(msg.event, msg.payload);
          return;
        }
        if (msg.kind === "callback_req") {
          const req = handle.pending.get(msg.requestId);
          if (!req?.onCallback) {
            sendRaw({ kind: "callback_res", id: msg.id, ok: false, error: { message: "未注册回调处理器。" } });
            return;
          }
          void req.onCallback(msg.callback, msg.payload)
            .then((result) => sendRaw({ kind: "callback_res", id: msg.id, ok: true, result }))
            .catch((error) => sendRaw({ kind: "callback_res", id: msg.id, ok: false, error: serializeError(error) }));
        }
      },
      (error) => {
        this.options.onWorkerLog?.(userId, `[ipc-parse-error] ${error.message}`);
      },
    );

    child.stdout.on("data", parser);

    const onExit = (reason: string) => {
      if (handle.closed) return;
      handle.closed = true;
      // 仅当退出的仍是该用户当前活跃 Worker 时才清理共享状态，避免旧 Worker 退出误伤新 Worker
      if (this.workers.get(userId) === handle) {
        this.workers.delete(userId);
        this.options.proxy.revokeUser(userId);
        this.knownHomeDirs.delete(userId);
      }
      killProcessTree(child, detached, "SIGTERM");
      if (detached && child.pid) {
        const killTimer = setTimeout(() => {
          killProcessTree(child, detached, "SIGKILL");
        }, 500);
        killTimer.unref?.();
      }
      const detail = stderrChunks.length > 0 ? ` (${stderrChunks.slice(-3).join(" | ")})` : "";
      const err = backendError("backend.unavailable", `用户隔离 Worker 已退出：${reason}${detail}`);
      rejectAllPending(err);
    };

    child.once("error", (error) => onExit(error.message));
    child.once("exit", (code, signal) => onExit(signal ? `signal ${signal}` : `code ${code ?? "unknown"}`));

    try {
      const sanitizedBrowser = this.options.browserConfig
        ? {
            enabled: this.options.browserConfig.enabled,
            mode: this.options.browserConfig.mode,
            ...(this.options.browserConfig.executablePath ? { executablePath: this.options.browserConfig.executablePath } : {}),
            idleTimeoutMs: this.options.browserConfig.idleTimeoutMs,
            navigationTimeoutMs: this.options.browserConfig.navigationTimeoutMs,
            allowPrivateNetwork: this.options.browserConfig.allowPrivateNetwork,
            persistProfile: this.options.browserConfig.persistProfile,
            viewport: this.options.browserConfig.viewport,
            ...(this.options.browserConfig.maxPagesPerUser !== undefined
              ? { maxPagesPerUser: this.options.browserConfig.maxPagesPerUser }
              : {}),
          }
        : undefined;
      await this.sendRpc(
        handle,
        "init",
        {
          userId,
          homeDir: spec.homeDir,
          virtualGlobal: snapshot,
          sessionMode: this.sessionMode,
          maxPendingOperationsPerUser: this.maxPendingOperationsPerUser,
          ...(sanitizedBrowser ? { browser: sanitizedBrowser } : {}),
          ...(this.options.controlPlaneBrowser ? { useControlPlaneBrowser: true } : {}),
        },
        undefined,
        30_000,
      );
      if (handle.closed) {
        throw backendError("backend.unavailable", "用户隔离 Worker 在初始化完成前已退出。");
      }
      if (isSuperseded()) {
        await this.terminateHandle(handle, false);
        throw backendError("runtime.invalidated", "用户隔离 Worker 启动期间已被中止。");
      }
      this.workers.set(userId, handle);
      return handle;
    } catch (error) {
      await this.terminateHandle(handle, false);
      if (!this.workers.has(userId)) {
        this.options.proxy.revokeUser(userId);
        this.knownHomeDirs.delete(userId);
      }
      throw error;
    }
  }

  private async syncGlobalConfigIfChanged(handle: WorkerProcessHandle): Promise<void> {
    const currentVersion = await this.options.configService.getGlobalConfigVersion();
    if (handle.globalConfigVersion === currentVersion) return;
    const snapshot = await this.options.proxy.buildWorkerSnapshot(handle.userId);
    await this.sendRpc(handle, "globalConfig.refresh", snapshot);
    handle.globalConfigVersion = snapshot.version;
  }

  private sendRpc<T>(
    handle: WorkerProcessHandle,
    method: string,
    params?: unknown,
    hooks?: {
      onEvent?: (event: string, payload: unknown) => void;
      onCallback?: (callback: string, payload: unknown) => Promise<unknown>;
    },
    timeoutMs?: number,
  ): Promise<T> {
    if (handle.closed || !handle.child.stdin.writable) {
      return Promise.reject(backendError("backend.unavailable", "用户隔离 Worker 连接已关闭。"));
    }
    const id = `req_${randomUUID()}`;
    handle.activeCalls += 1;
    handle.lastAccess = Date.now();
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!handle.pending.delete(id)) return;
          handle.activeCalls = Math.max(0, handle.activeCalls - 1);
          reject(backendError("backend.unavailable", `用户隔离 Worker RPC 超时 (${method}, ${timeoutMs}ms)。`));
        }, timeoutMs);
        timer.unref?.();
      }
      handle.pending.set(id, {
        resolve: (value) => {
          clearTimer();
          handle.activeCalls = Math.max(0, handle.activeCalls - 1);
          handle.lastAccess = Date.now();
          resolve(value as T);
        },
        reject: (error) => {
          clearTimer();
          handle.activeCalls = Math.max(0, handle.activeCalls - 1);
          handle.lastAccess = Date.now();
          reject(error);
        },
        onEvent: hooks?.onEvent,
        onCallback: hooks?.onCallback,
      });
      try {
        handle.child.stdin.write(`${JSON.stringify({ kind: "req", id, method, params })}\n`);
      } catch (error) {
        clearTimer();
        handle.pending.delete(id);
        handle.activeCalls = Math.max(0, handle.activeCalls - 1);
        reject(backendError("backend.unavailable", `写入 Worker IPC 失败: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  }

  async abortRunningRuntime(userId: string, scope?: ConversationScope): Promise<AbortResult> {
    const handle = this.workers.get(userId);
    if (!handle || handle.closed) {
      return { aborted: false, clearedQueuedRequests: false };
    }
    return this.sendRpc<AbortResult>(
      handle,
      "runtime.abort",
      { ...(scope ? { scope } : {}) },
      undefined,
      CONTROL_RPC_TIMEOUT_MS,
    );
  }

  async callWorker<T>(
    userId: string,
    method: string,
    params?: unknown,
    hooks?: {
      onEvent?: (event: string, payload: unknown) => void;
      onCallback?: (callback: string, payload: unknown) => Promise<unknown>;
    },
  ): Promise<T> {
    const handle = await this.ensureWorker(userId);
    return this.sendRpc<T>(handle, method, params, hooks);
  }

  async registerControlPlaneDeliveryProposal(userId: string, relativePath: string) {
    return this.options.fileDelivery.propose(userId, relativePath);
  }

  /** 控制面代理远端 CDP 浏览器调用（确保远程 CDP 凭据与多用户 BrowserContext 隔离不暴露给 Worker）。 */
  async handleControlPlaneBrowserCall(userId: string, rawPayload: unknown): Promise<unknown> {
    const browser = this.options.controlPlaneBrowser;
    if (!browser) {
      throw new Error("控制面未配置远程浏览器实例。");
    }
    const payload = (rawPayload ?? {}) as Record<string, unknown>;
    const op = String(payload.op ?? "");
    const scopeKey = String(payload.scopeKey ?? userId);
    switch (op) {
      case "open":
        return browser.open(userId, scopeKey, String(payload.target ?? ""), payload.options as BrowserOpenOptions | undefined);
      case "snapshot":
        return browser.snapshot(userId, scopeKey, payload.options as BrowserSnapshotOptions | undefined);
      case "act":
        return browser.act(userId, scopeKey, payload.input as BrowserActInput);
      case "screenshot":
        return browser.screenshot(userId, scopeKey, payload.options as BrowserScreenshotOptions | undefined);
      case "evaluate":
        return browser.evaluate(userId, scopeKey, String(payload.script ?? ""), payload.options as BrowserEvalOptions | undefined);
      default:
        throw new Error(`未知的浏览器回调操作：${op}`);
    }
  }

  private async terminateHandle(handle: WorkerProcessHandle, graceful: boolean): Promise<void> {
    if (this.workers.get(handle.userId) === handle) {
      this.workers.delete(handle.userId);
      this.options.proxy.revokeUser(handle.userId);
      this.knownHomeDirs.delete(handle.userId);
    }

    if (graceful && !handle.closed) {
      const waitExit = new Promise<void>((resolve) => {
        if (handle.closed) {
          resolve();
          return;
        }
        const graceTimer = setTimeout(resolve, 1_500);
        graceTimer.unref?.();
        handle.child.once("exit", () => {
          clearTimeout(graceTimer);
          resolve();
        });
      });
      await this.sendRpc(handle, "shutdown", undefined, undefined, 1_500).catch(() => undefined);
      await waitExit;
    }
    if (!handle.closed) {
      killProcessTree(handle.child, handle.detached, "SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!handle.closed) killProcessTree(handle.child, handle.detached, "SIGKILL");
          resolve();
        }, 500);
        timer.unref?.();
        handle.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (handle.pending.size > 0) {
      const err = backendError("backend.unavailable", "用户隔离 Worker 已停止。");
      for (const req of handle.pending.values()) req.reject(err);
      handle.pending.clear();
    }
    handle.closed = true;
  }

  private async terminateWorker(userId: string, graceful: boolean): Promise<boolean> {
    this.workerGenerations.set(userId, (this.workerGenerations.get(userId) ?? 0) + 1);
    const starting = this.startingWorkers.get(userId);
    const handle = this.workers.get(userId);
    if (handle) {
      await this.terminateHandle(handle, graceful);
    } else {
      this.options.proxy.revokeUser(userId);
      this.knownHomeDirs.delete(userId);
    }
    await this.options.controlPlaneBrowser?.closeUser(userId).catch(() => undefined);
    if (starting) {
      const startedHandle = await starting.catch(() => undefined);
      if (startedHandle && !startedHandle.closed) {
        await this.terminateHandle(startedHandle, false);
      }
      return true;
    }
    return Boolean(handle);
  }

  // ---- AgentBackend ----

  async openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime> {
    const { userId, workspaceDir, agentDir, conversationScope, preferredDefaultModel, ephemeral, freshSession, browserEnabled } = input;
    if (conversationScope && (!conversationScope.id.trim() || conversationScope.id.length > 512)) {
      throw backendError("runtime.invalidated", "Conversation scope ID 必须是 1 到 512 个字符。");
    }
    const preSpawnWorkspace = this.options.userSpace.workspace(userId);
    const preSpawnAgentDir = this.options.userSpace.agentDir(userId);
    await this.ensureWorker(userId);
    const postSpawnWorkspace = this.options.userSpace.workspace(userId);
    const postSpawnAgentDir = this.options.userSpace.agentDir(userId);
    const matchesPreSpawn = workspaceDir === preSpawnWorkspace && agentDir === preSpawnAgentDir;
    const matchesPostSpawn = workspaceDir === postSpawnWorkspace && agentDir === postSpawnAgentDir;
    if (!matchesPreSpawn && !matchesPostSpawn) {
      throw backendError("runtime.invalidated", "用户 runtime 目录与当前 DI 用户空间不一致。");
    }
    const key = this.runtimeKey(userId, conversationScope);
    const existing = this.runtimeHandles.get(key);
    if (existing) {
      if (preferredDefaultModel !== undefined) existing.setPreferredDefaultModel(preferredDefaultModel);
      if (freshSession !== undefined) existing.setFreshSession(freshSession);
      if ("browserEnabled" in input) existing.setBrowserEnabled(browserEnabled);
      return existing;
    }
    const handle = new RemoteUserAgentRuntime(
      this,
      userId,
      key,
      conversationScope,
      preferredDefaultModel,
      ephemeral,
      freshSession,
      browserEnabled,
    );
    this.runtimeHandles.set(key, handle);
    try {
      await this.callWorker(userId, "runtime.open", {
        ...(conversationScope ? { scope: conversationScope } : {}),
        ...(preferredDefaultModel ? { preferredDefaultModel } : {}),
        ...(ephemeral ? { ephemeral: true } : {}),
        ...(freshSession ? { freshSession: true } : {}),
        ...(browserEnabled !== undefined ? { browserEnabled } : {}),
      });
    } catch (error) {
      if (this.runtimeHandles.get(key) === handle) this.runtimeHandles.delete(key);
      handle.invalidateFromBackend();
      throw error;
    }
    return handle;
  }

  async releaseRuntimeHandle(runtimeKey: string, runtime: RemoteUserAgentRuntime): Promise<void> {
    if (this.runtimeHandles.get(runtimeKey) === runtime) {
      this.runtimeHandles.delete(runtimeKey);
    }
    const worker = this.workers.get(runtime.userId);
    if (worker && !worker.closed) {
      await this.sendRpc(
        worker,
        "runtime.dispose",
        { ...(runtime.conversationScope ? { scope: runtime.conversationScope } : {}) },
        undefined,
        CONTROL_RPC_TIMEOUT_MS,
      ).catch(() => undefined);
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    for (const handle of this.runtimeHandles.values()) {
      handle.invalidateFromBackend();
    }
    this.runtimeHandles.clear();
    const allUsers = new Set([...this.workers.keys(), ...this.startingWorkers.keys()]);
    await Promise.allSettled([...allUsers].map((userId) => this.terminateWorker(userId, true)));
    await this.options.controlPlaneBrowser?.shutdown().catch(() => undefined);
    await this.options.proxy.stop();
  }

  // ---- RuntimeAdministration ----

  async listActiveRuntimes(): Promise<ActiveRuntimeInfo[]> {
    const results: ActiveRuntimeInfo[] = [];
    for (const [userId, handle] of this.workers) {
      if (handle.closed) continue;
      try {
        const list = await this.sendRpc<ActiveRuntimeInfo[]>(handle, "admin.listActiveRuntimes", undefined, undefined, 5_000);
        results.push(...list);
      } catch {
        results.push({
          userId,
          queued: false,
          queuedRequests: handle.activeCalls,
          cached: true,
          lastAccess: handle.lastAccess,
        });
      }
    }
    return results.sort((a, b) => a.userId.localeCompare(b.userId));
  }

  async abortUser(userId: string): Promise<RuntimeAbortInfo> {
    const handle = this.workers.get(userId);
    if (!handle || handle.closed) {
      return { userId, aborted: false, clearedQueuedRequests: false };
    }
    return this.sendRpc<RuntimeAbortInfo>(handle, "admin.abortUser", undefined, undefined, CONTROL_RPC_TIMEOUT_MS).catch(() => ({
      userId,
      aborted: false,
      clearedQueuedRequests: false,
    }));
  }

  async invalidateUser(userId: string): Promise<boolean> {
    let invalidated = false;
    for (const [key, handle] of [...this.runtimeHandles.entries()]) {
      if (handle.userId === userId) {
        handle.invalidateFromBackend();
        this.runtimeHandles.delete(key);
        invalidated = true;
      }
    }
    const terminated = await this.terminateWorker(userId, true);
    return invalidated || terminated;
  }

  // ---- UserSpaceDriver (all executed inside unprivileged user Worker) ----

  async ensureHome(userId: string): Promise<void> {
    await this.callWorker(userId, "userSpace.ensureHome");
  }

  async applyInstanceProfile(
    userId: string,
    profile?: ChannelInstanceProfile,
    templateFiles?: TemplateFilePayload[],
  ): Promise<void> {
    await this.callWorker(userId, "userSpace.applyInstanceProfile", {
      profile,
      ...(templateFiles?.length
        ? {
            templateFiles: templateFiles.map((item) => ({
              relativePath: item.relativePath,
              dataBase64: item.dataBase64,
            })),
          }
        : {}),
    });
  }

  async resolveWorkspaceOutputPath(
    userId: string,
    relativePath: string,
  ): Promise<{ path: string; relativePath: string }> {
    return this.callWorker<{ path: string; relativePath: string }>(userId, "userSpace.resolveWorkspaceOutputPath", {
      relativePath,
    });
  }

  async writeWorkspaceFile(
    userId: string,
    relativePath: string,
    data: Buffer,
  ): Promise<{ path: string; relativePath: string; size: number }> {
    return this.callWorker<{ path: string; relativePath: string; size: number }>(userId, "userSpace.writeWorkspaceFile", {
      relativePath,
      dataBase64: data.toString("base64"),
    });
  }

  async writeInboxFile(userId: string, filename: string, data: Buffer): Promise<string> {
    const res = await this.callWorker<{ path: string }>(userId, "userSpace.writeInboxFile", {
      filename,
      dataBase64: data.toString("base64"),
    });
    return res.path;
  }

  async listWorkspaceFiles(userId: string, options?: ListWorkspaceFilesOptions): Promise<WorkspaceFileEntry[]> {
    const res = await this.callWorker<Array<{ relativePath: string; size: number; modified: string }>>(
      userId,
      "userSpace.listWorkspaceFiles",
      options?.suffix ? { suffix: options.suffix } : undefined,
    );
    return res.map((item) => ({
      relativePath: item.relativePath,
      size: item.size,
      modified: new Date(item.modified),
    }));
  }

  async readWorkspaceFile(userId: string, relativePath: string): Promise<WorkspaceFileContent> {
    const res = await this.callWorker<{ path: string; relativePath: string; size: number; dataBase64: string }>(
      userId,
      "userSpace.readWorkspaceFile",
      { relativePath },
    );
    const data = Buffer.from(String(res.dataBase64 ?? ""), "base64");
    if (data.length > MAX_WORKSPACE_READ_BYTES) {
      throw new Error("文件超过 20 MiB 发送限制。");
    }
    return {
      path: res.path,
      relativePath: res.relativePath,
      size: data.length,
      data,
    };
  }

  // ---- ProviderManagement (delegated to unprivileged user Worker) ----

  list(userId: string): Promise<ProviderInfo[]> {
    return this.callWorker(userId, "provider.list");
  }

  get(userId: string, providerId: string): Promise<ProviderInfo | undefined> {
    return this.callWorker(userId, "provider.get", { providerId });
  }

  prepareAuto(
    userId: string,
    operation: "add" | "edit",
    providerId: string,
    baseUrl: string,
    requestedModelIds: string[],
  ): Promise<ProviderDraft | ProviderProtocolChoice> {
    return this.callWorker<ProviderDraft | ProviderProtocolChoice>(userId, "provider.prepareAuto", {
      operation,
      providerId,
      baseUrl,
      requestedModelIds,
    });
  }

  chooseProtocol(userId: string, token: string, protocol: string): Promise<ProviderDraft> {
    return this.callWorker<ProviderDraft>(userId, "provider.chooseProtocol", { token, protocol });
  }

  commit(userId: string, token: string): Promise<ProviderInfo> {
    return this.callWorker<ProviderInfo>(userId, "provider.commit", { token });
  }

  cancel(userId: string, token: string): Promise<boolean> {
    return this.callWorker<boolean>(userId, "provider.cancel", { token });
  }

  remove(userId: string, providerId: string): Promise<boolean> {
    return this.callWorker(userId, "provider.remove", { providerId });
  }

  reset(userId: string, providerId: string): Promise<boolean> {
    return this.callWorker(userId, "provider.reset", { providerId });
  }
}
