/**
 * PiWorkerHost：在独立（降权）子进程 `di _worker` 中运行单用户的完整 PiAgentBackend。
 *
 * 安全不变量：
 * 1. 当传入 expectUid / expectGid 时，启动前强制校验当前进程 UID/GID 与附加组（fail-closed，
 *    发现 uid===0 或不匹配立即以退出码 77 退出）；
 * 2. 将 console.log/info/warn/debug 全部重定向到 stderr，确保 stdout 仅为纯净 NDJSON 协议流；
 * 3. 不读取控制面目录的任何全局 auth.json / models.json，仅使用经 stdin 下发的内存脱敏快照。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { FileDeliveryService } from "../../../domain/delivery/file-delivery-service.js";
import { UserSpace, type TemplateFilePayload } from "../../../domain/userspace/user-space.js";
import type {
  BackendAuthEvent,
  BackendAuthPrompt,
  BackendImageInput,
  SafeSettingKey,
  ThinkingLevel,
} from "../../../ports/agent/types.js";
import {
  DEFAULT_BROWSER_CONFIG,
  type BrowserActInput,
  type BrowserActionResult,
  type BrowserConfig,
  type BrowserEvalOptions,
  type BrowserEvalResult,
  type BrowserOpenOptions,
  type BrowserOpenResult,
  type BrowserPort,
  type BrowserScreenshotOptions,
  type BrowserScreenshotResult,
  type BrowserSnapshotOptions,
  type BrowserSnapshotResult,
} from "../../../ports/browser/browser.js";
import type { ChannelInstanceProfile, ConversationScope } from "../../../ports/platform/types.js";
import type { UserAgentRuntime } from "../../../ports/agent/agent-backend.js";
import { CdpBrowserManager } from "../../browser/cdp-browser-manager.js";
import { PiAgentBackend } from "../agent/pi-agent-backend.js";
import { PiConfigService, type VirtualGlobalConfig } from "../config/pi-config-service.js";
import { PiProviderManagement } from "../provider/pi-provider-service.js";
import {
  createNdjsonParser,
  deserializeError,
  serializeError,
  type WorkerWireMessage,
} from "./worker-protocol.js";

export interface RunPiWorkerOptions {
  expectUid?: number;
  expectGid?: number;
}

export interface WorkerInitParams {
  userId: string;
  homeDir: string;
  virtualGlobal: VirtualGlobalConfig;
  sessionMode?: "persistent" | "memory";
  maxPendingOperationsPerUser?: number;
  browser?: Omit<BrowserConfig, "cdpUrl" | "cdpAuthToken">;
  useControlPlaneBrowser?: boolean;
}

interface ScopedRuntimeKey {
  scope?: ConversationScope;
  preferredDefaultModel?: string;
  ephemeral?: boolean;
  freshSession?: boolean;
  browserEnabled?: boolean;
}

function assertPrivilegesDropped(options: RunPiWorkerOptions): void {
  if (options.expectUid === undefined && options.expectGid === undefined) return;
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") {
    throw new Error("当前平台不支持 POSIX UID/GID 校验，拒绝启动隔离 Worker。");
  }
  const actualUid = process.getuid();
  const actualGid = process.getgid();
  const effectiveUid = typeof process.geteuid === "function" ? process.geteuid() : actualUid;
  const effectiveGid = typeof process.getegid === "function" ? process.getegid() : actualGid;
  if (actualUid === 0 || effectiveUid === 0) {
    throw new Error("安全拒绝：隔离 Worker 禁止以 root (uid=0) 运行。");
  }
  if (actualGid === 0 || effectiveGid === 0) {
    throw new Error("安全拒绝：隔离 Worker 禁止以 root 组 (gid=0) 运行。");
  }
  if (options.expectUid !== undefined && (actualUid !== options.expectUid || effectiveUid !== options.expectUid)) {
    throw new Error(`安全拒绝：Worker 实际 UID (${actualUid}/${effectiveUid}) 与预期 (${options.expectUid}) 不匹配。`);
  }
  if (options.expectGid !== undefined && (actualGid !== options.expectGid || effectiveGid !== options.expectGid)) {
    throw new Error(`安全拒绝：Worker 实际 GID (${actualGid}/${effectiveGid}) 与预期 (${options.expectGid}) 不匹配。`);
  }
  if (typeof process.getgroups === "function") {
    const groups = process.getgroups();
    if (groups.includes(0)) {
      throw new Error(`安全拒绝：Worker 附加组仍包含 root 组 (0): [${groups.join(", ")}]`);
    }
  }
}

export async function runPiWorker(options: RunPiWorkerOptions = {}): Promise<void> {
  try {
    assertPrivilegesDropped(options);
  } catch (error) {
    process.stderr.write(`[worker-security] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(77);
  }

  // 独占原始 stdout 写函数，接管 process.stdout.write 与 console.* 到 stderr，防止任意库/Extension 污染 NDJSON 帧
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    if (typeof encoding === "function") {
      return process.stderr.write(chunk, encoding);
    }
    return process.stderr.write(chunk, encoding, cb);
  }) as typeof process.stdout.write;
  const formatArg = (item: unknown): string => {
    if (typeof item === "string") return item;
    if (item instanceof Error) return item.stack || item.message;
    try {
      return JSON.stringify(item);
    } catch {
      return inspect(item, { depth: 3, breakLength: Infinity });
    }
  };
  const logToStderr = (...args: unknown[]) => {
    process.stderr.write(`${args.map(formatArg).join(" ")}\n`);
  };
  console.log = logToStderr;
  console.info = logToStderr;
  console.debug = logToStderr;
  console.warn = logToStderr;

  let stdoutClosed = false;
  const send = (message: WorkerWireMessage): void => {
    if (stdoutClosed) return;
    try {
      rawStdoutWrite(`${JSON.stringify(message)}\n`);
    } catch {
      stdoutClosed = true;
    }
  };

  let initialized = false;
  let userId = "";
  let userSpace!: UserSpace;
  let config!: PiConfigService;
  let fileDelivery!: FileDeliveryService;
  let provider!: PiProviderManagement;
  let backend!: PiAgentBackend;

  const pendingCallbacks = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const chatRequestIdStorage = new AsyncLocalStorage<string>();

  const requestCallback = <T>(
    requestId: string,
    callback: string,
    payload?: unknown,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(new Error("认证输入已超时或取消。"));
    }
    const id = `cb_${randomUUID()}`;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!pendingCallbacks.delete(id)) return;
        reject(new Error("认证输入已超时或取消。"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingCallbacks.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value as T);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      send({ kind: "callback_req", id, requestId, callback, payload });
    });
  };

  const ensureInit = () => {
    if (!initialized) throw new Error("Worker 尚未完成 init 初始化。");
  };

  const openRuntime = async (params: ScopedRuntimeKey): Promise<UserAgentRuntime> => {
    ensureInit();
    return backend.openUserRuntime({
      userId,
      workspaceDir: userSpace.workspace(userId),
      agentDir: userSpace.agentDir(userId),
      conversationScope: params.scope,
      preferredDefaultModel: params.preferredDefaultModel,
      ephemeral: params.ephemeral,
      freshSession: params.freshSession,
      ...(params.browserEnabled !== undefined ? { browserEnabled: params.browserEnabled } : {}),
    });
  };

  let shuttingDown = false;
  const shutdownAndExit = async (forceAbort = false): Promise<void> => {
    if (shuttingDown) {
      if (forceAbort && initialized) {
        await backend.abortUser(userId).catch(() => undefined);
      }
      return;
    }
    shuttingDown = true;
    for (const pending of pendingCallbacks.values()) {
      pending.reject(new Error("Worker 正在关闭。"));
    }
    pendingCallbacks.clear();
    if (initialized) {
      await backend.shutdown().catch(() => undefined);
    }
    process.exit(0);
  };

  const handleRequest = async (id: string, method: string, rawParams: unknown): Promise<unknown> => {
    const p = (rawParams ?? {}) as Record<string, unknown>;

    if (method === "init") {
      const initParams = rawParams as WorkerInitParams;
      if (!initParams?.userId || !initParams?.homeDir || !initParams?.virtualGlobal) {
        throw new Error("init 参数不完整。");
      }
      userId = initParams.userId;
      userSpace = new UserSpace(initParams.homeDir, { resolveHomeDir: () => initParams.homeDir });
      config = new PiConfigService(userSpace, { virtualGlobal: initParams.virtualGlobal });
      fileDelivery = new FileDeliveryService(userSpace);
      provider = new PiProviderManagement(userSpace, config);
      const browserConfig = initParams.browser ?? DEFAULT_BROWSER_CONFIG;
      const browserPort: BrowserPort = initParams.useControlPlaneBrowser
        ? {
            open: (_u, scopeKey, target, options?: BrowserOpenOptions) => {
              const reqId = chatRequestIdStorage.getStore();
              if (!reqId) return Promise.reject(new Error("缺少浏览器回调上下文。"));
              return requestCallback<BrowserOpenResult>(reqId, "browser.call", { op: "open", scopeKey, target, options });
            },
            snapshot: (_u, scopeKey, options?: BrowserSnapshotOptions) => {
              const reqId = chatRequestIdStorage.getStore();
              if (!reqId) return Promise.reject(new Error("缺少浏览器回调上下文。"));
              return requestCallback<BrowserSnapshotResult>(reqId, "browser.call", { op: "snapshot", scopeKey, options });
            },
            act: (_u, scopeKey, input: BrowserActInput) => {
              const reqId = chatRequestIdStorage.getStore();
              if (!reqId) return Promise.reject(new Error("缺少浏览器回调上下文。"));
              return requestCallback<BrowserActionResult>(reqId, "browser.call", { op: "act", scopeKey, input });
            },
            screenshot: (_u, scopeKey, options?: BrowserScreenshotOptions) => {
              const reqId = chatRequestIdStorage.getStore();
              if (!reqId) return Promise.reject(new Error("缺少浏览器回调上下文。"));
              return requestCallback<BrowserScreenshotResult>(reqId, "browser.call", { op: "screenshot", scopeKey, options });
            },
            evaluate: (_u, scopeKey, script: string, options?: BrowserEvalOptions) => {
              const reqId = chatRequestIdStorage.getStore();
              if (!reqId) return Promise.reject(new Error("缺少浏览器回调上下文。"));
              return requestCallback<BrowserEvalResult>(reqId, "browser.call", { op: "evaluate", scopeKey, script, options });
            },
            closeUser: async () => undefined,
            shutdown: async () => undefined,
          }
        : new CdpBrowserManager({ userSpace, config: browserConfig });
      backend = new PiAgentBackend(userSpace, config, fileDelivery, {
        sessionMode: initParams.sessionMode ?? "persistent",
        maxPendingOperationsPerUser: initParams.maxPendingOperationsPerUser,
        browser: browserPort,
        browserDefaultEnabled: Boolean(browserConfig.enabled),
      });
      initialized = true;
      return {
        userId,
        homeDir: userSpace.home(userId),
        workspaceDir: userSpace.workspace(userId),
        agentDir: userSpace.agentDir(userId),
        pid: process.pid,
        uid: typeof process.getuid === "function" ? process.getuid() : undefined,
        gid: typeof process.getgid === "function" ? process.getgid() : undefined,
      };
    }

    if (method === "shutdown") {
      setTimeout(() => {
        void shutdownAndExit();
      }, 10);
      return { ok: true };
    }

    ensureInit();

    if (method === "globalConfig.refresh") {
      config.setVirtualGlobal(rawParams as VirtualGlobalConfig);
      return { ok: true };
    }

    // ---- UserSpace I/O (runs strictly under target user UID) ----
    if (method === "userSpace.ensureHome") {
      await userSpace.ensureHome(userId);
      return { ok: true };
    }
    if (method === "userSpace.applyInstanceProfile") {
      const rawTemplates = Array.isArray(p.templateFiles)
        ? (p.templateFiles as Array<{ relativePath?: unknown; dataBase64?: unknown }>)
            .filter((item) => typeof item?.relativePath === "string" && typeof item?.dataBase64 === "string")
            .map((item): TemplateFilePayload => ({
              relativePath: String(item.relativePath),
              dataBase64: String(item.dataBase64),
            }))
        : undefined;
      await userSpace.applyInstanceProfile(
        userId,
        p.profile as ChannelInstanceProfile | undefined,
        rawTemplates,
      );
      return { ok: true };
    }
    if (method === "userSpace.resolveWorkspaceOutputPath") {
      return userSpace.resolveWorkspaceOutputPath(userId, String(p.relativePath ?? ""));
    }
    if (method === "userSpace.writeWorkspaceFile") {
      const data = Buffer.from(String(p.dataBase64 ?? ""), "base64");
      return userSpace.writeWorkspaceFile(userId, String(p.relativePath ?? ""), data);
    }
    if (method === "userSpace.writeInboxFile") {
      const data = Buffer.from(String(p.dataBase64 ?? ""), "base64");
      const savedPath = await userSpace.writeInboxFile(userId, String(p.filename ?? ""), data);
      return { path: savedPath };
    }
    if (method === "userSpace.listWorkspaceFiles") {
      const suffix = typeof p.suffix === "string" && p.suffix ? p.suffix : undefined;
      const files = await userSpace.listWorkspaceFiles(userId, suffix ? { suffix } : undefined);
      return files.map((item) => ({
        relativePath: item.relativePath,
        size: item.size,
        modified: item.modified.toISOString(),
      }));
    }
    if (method === "userSpace.readWorkspaceFile") {
      const file = await userSpace.readWorkspaceFile(userId, String(p.relativePath ?? ""));
      return {
        path: file.path,
        relativePath: file.relativePath,
        size: file.size,
        dataBase64: file.data.toString("base64"),
      };
    }

    // ---- ProviderManagement (runs strictly under target user UID) ----
    if (method === "provider.list") return provider.list(userId);
    if (method === "provider.get") return provider.get(userId, String(p.providerId ?? ""));
    if (method === "provider.prepareAuto") {
      return provider.prepareAuto(
        userId,
        p.operation as "add" | "edit",
        String(p.providerId ?? ""),
        String(p.baseUrl ?? ""),
        (p.requestedModelIds as string[]) ?? [],
      );
    }
    if (method === "provider.chooseProtocol") {
      return provider.chooseProtocol(userId, String(p.token ?? ""), String(p.protocol ?? ""));
    }
    if (method === "provider.commit") return provider.commit(userId, String(p.token ?? ""));
    if (method === "provider.cancel") return provider.cancel(userId, String(p.token ?? ""));
    if (method === "provider.remove") return provider.remove(userId, String(p.providerId ?? ""));
    if (method === "provider.reset") return provider.reset(userId, String(p.providerId ?? ""));

    // ---- RuntimeAdministration ----
    if (method === "admin.listActiveRuntimes") return backend.listActiveRuntimes();
    if (method === "admin.abortUser") return backend.abortUser(userId);
    if (method === "admin.invalidateUser") return backend.invalidateUser(userId);

    // ---- UserAgentRuntime methods ----
    const runtimeKey: ScopedRuntimeKey = {
      scope: p.scope as ConversationScope | undefined,
      preferredDefaultModel: p.preferredDefaultModel as string | undefined,
      ephemeral: p.ephemeral ? true : undefined,
      freshSession: p.freshSession ? true : undefined,
      browserEnabled: typeof p.browserEnabled === "boolean" ? p.browserEnabled : undefined,
    };
    const runtime = await openRuntime(runtimeKey);

    switch (method) {
      case "runtime.open":
        return { ok: true };
      case "runtime.invalidate":
        await runtime.invalidate();
        return { ok: true };
      case "runtime.dispose":
        await runtime.dispose();
        return { ok: true };
      case "runtime.chat": {
        const wantProgress = Boolean(p.withProgress);
        return chatRequestIdStorage.run(id, () =>
          runtime.chat(
            String(p.text ?? ""),
            wantProgress
              ? async (snapshot: string, meta) => {
                  send({ kind: "event", requestId: id, event: "progress", payload: { text: snapshot, ...(meta ? { meta } : {}) } });
                }
              : undefined,
            p.images as BackendImageInput[] | undefined,
            Boolean(p.expandPromptTemplates),
          ),
        );
      }
      case "runtime.executeShell": {
        const wantProgress = Boolean(p.withProgress);
        return runtime.executeShell(
          String(p.command ?? ""),
          Boolean(p.excludeFromContext),
          wantProgress
            ? async (chunk: string) => {
                send({ kind: "event", requestId: id, event: "progress", payload: { text: chunk } });
              }
            : undefined,
        );
      }
      case "runtime.abort":
        return runtime.abort();
      case "runtime.compact":
        return runtime.compact(p.instructions as string | undefined);
      case "runtime.getThinking":
        return runtime.getThinking();
      case "runtime.setThinking":
        return runtime.setThinking(p.level as ThinkingLevel, Boolean(p.persist));
      case "runtime.getModelScope":
        return runtime.getModelScope();
      case "runtime.toggleScopedModel":
        return runtime.toggleScopedModel(String(p.provider ?? ""), String(p.modelId ?? ""));
      case "runtime.setModelScope": {
        const refs = Array.isArray(p.modelRefs) ? p.modelRefs.map((item) => String(item)) : [];
        if (runtime.setModelScope) {
          return runtime.setModelScope(refs, Boolean(p.persist));
        }
        throw new Error("当前 Agent runtime 不支持批量保存常用模型。");
      }
      case "runtime.saveModelScope":
        return runtime.saveModelScope();
      case "runtime.resetModelScope":
        return runtime.resetModelScope(Boolean(p.persist));
      case "runtime.listModels":
        return runtime.listModels();
      case "runtime.switchModel":
        return runtime.switchModel(String(p.provider ?? ""), String(p.modelId ?? ""), Boolean(p.persist));
      case "runtime.listLoginMethods":
        return runtime.listLoginMethods();
      case "runtime.login": {
        return runtime.login(
          String(p.providerId ?? ""),
          p.type as "api_key" | "oauth",
          async (promptReq: BackendAuthPrompt) => {
            const { signal, ...serializable } = promptReq;
            return requestCallback<string>(id, "auth.prompt", serializable, signal);
          },
          async (authEvent: BackendAuthEvent) => {
            send({ kind: "event", requestId: id, event: "auth.event", payload: authEvent });
          },
        );
      }
      case "runtime.listStoredCredentials":
        return runtime.listStoredCredentials();
      case "runtime.logout":
        return runtime.logout(String(p.providerId ?? ""));
      case "runtime.getSafeSettings":
        return runtime.getSafeSettings();
      case "runtime.setSafeSetting":
        return runtime.setSafeSetting(p.key as SafeSettingKey, Boolean(p.enabled));
      case "runtime.listResourceCommands":
        return runtime.listResourceCommands();
      case "runtime.hasResourceCommand":
        return runtime.hasResourceCommand(String(p.name ?? ""));
      case "runtime.reload":
        await runtime.reload();
        return { ok: true };
      case "runtime.getSessionStats":
        return runtime.getSessionStats();
      case "runtime.listSessions": {
        const list = await runtime.listSessions();
        return list.map((item) => ({
          ...item,
          created: item.created.toISOString(),
          modified: item.modified.toISOString(),
        }));
      }
      case "runtime.getSessionName":
        return runtime.getSessionName();
      case "runtime.setSessionName":
        return runtime.setSessionName(String(p.name ?? ""));
      case "runtime.listForkPoints":
        return runtime.listForkPoints();
      case "runtime.forkSession":
        return runtime.forkSession(String(p.entryId ?? ""));
      case "runtime.cloneSession":
        return runtime.cloneSession();
      case "runtime.getBranchSummarySkipPrompt":
        return runtime.getBranchSummarySkipPrompt();
      case "runtime.listTreePoints":
        return runtime.listTreePoints();
      case "runtime.navigateTree":
        return runtime.navigateTree(
          String(p.entryId ?? ""),
          p.options as { summarize?: boolean; customInstructions?: string } | undefined,
        );
      case "runtime.exportSession":
        return runtime.exportSession(String(p.outputPath ?? ""), p.format as "html" | "jsonl");
      case "runtime.importSession":
        return runtime.importSession(String(p.inputPath ?? ""));
      case "runtime.resumeSession":
        return runtime.resumeSession(String(p.sessionId ?? ""));
      case "runtime.resetSession":
        await runtime.resetSession();
        return { ok: true };
      default:
        throw new Error(`未知的 Worker RPC 方法: ${method}`);
    }
  };

  const parser = createNdjsonParser(
    (msg) => {
      if (msg.kind === "callback_res") {
        const pending = pendingCallbacks.get(msg.id);
        if (!pending) return;
        pendingCallbacks.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(deserializeError(msg.error));
        return;
      }
      if (msg.kind === "req") {
        void handleRequest(msg.id, msg.method, msg.params)
          .then((result) => send({ kind: "res", id: msg.id, ok: true, result }))
          .catch((error) => send({ kind: "res", id: msg.id, ok: false, error: serializeError(error) }));
      }
    },
    (error) => {
      process.stderr.write(`[worker-ipc] ${error.message}\n`);
    },
  );

  process.stdout.on("error", () => {
    stdoutClosed = true;
    void shutdownAndExit(true);
  });
  process.stdin.on("data", parser);
  process.stdin.on("end", () => {
    void shutdownAndExit();
  });
  process.on("SIGTERM", () => {
    void shutdownAndExit(true);
  });
  process.on("SIGINT", () => {
    void shutdownAndExit(true);
  });

  // 阻塞直至进程结束
  await new Promise<void>(() => undefined);
}
