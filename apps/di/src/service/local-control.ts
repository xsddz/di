/**
 * 本地控制面 IPC（Unix Domain Socket + 内核权限隔离的每用户 0400 令牌）。
 *
 * 目标：让 `di ask`（无论已绑定普通 Linux 用户、root 默认或 root --user）与远程渠道（飞书等）
 * 统一经由同一控制面与 `os-user` 降权 Worker 执行，同时保持全局 API Key 零暴露：
 * - `<dataDir>` (`0711`)、`<dataDir>/run/` (`0711`) 与 `<dataDir>/run/tokens/` (`0711`) 允许本地用户穿越但不可列举；
 * - `<dataDir>/run/tokens/<uid>/` (`0711`, 属主 root) 内写入 256-bit 随机令牌 (`0400`, 属主 `uid:gid`)；
 * - 仅为控制面属主与 `managed: false`（显式绑定的宿主机真实 Linux 用户）签发令牌，绝不为 `di_*` 托管 Worker 签发；
 * - 非控制面属主经由本机控制面发起的请求严禁执行 `/admin`，杜绝降权进程向控制面提权；
 * - 复用控制面已预热的 Worker 与 GlobalProviderProxy，同时支持双向进度与 TTY 认证回调。
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { chmod, chown, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  CoreService,
  IncomingAttachment,
  OutgoingMessage,
  OutgoingProgress,
  PlatformRequestContext,
  RequestInputRequest,
  SecretInputRequest,
  UserRecord,
} from "@di/core";

const MAX_FRAME_BYTES = 48 * 1024 * 1024;
const MAX_CONCURRENT_SOCKETS = 32;
const PROBE_TIMEOUT_MS = 300;

export interface LocalControlPaths {
  runDir: string;
  socketPath: string;
  tokensDir: string;
}

export function resolveLocalControlPaths(dataDir: string): LocalControlPaths {
  const base = resolve(dataDir);
  const runDir = join(base, "run");
  return {
    runDir,
    socketPath: join(runDir, "control.sock"),
    tokensDir: join(runDir, "tokens"),
  };
}

export function tokenFilePathForUid(dataDir: string, uid: number): string {
  const { tokensDir } = resolveLocalControlPaths(dataDir);
  return join(tokensDir, String(uid), "token");
}

interface TokenEntry {
  uid: number;
  gid: number;
  token: string;
  isControlOwner: boolean;
  userId?: string;
}

type ClientToServerFrame =
  | {
      kind: "ask";
      id: string;
      token: string;
      targetUser?: string;
      text: string;
      attachments?: IncomingAttachment[];
      model?: string;
      thinking?: string;
      ephemeral?: boolean;
    }
  | {
      kind: "callback_res";
      id: string;
      ok: true;
      value: string;
    }
  | {
      kind: "callback_res";
      id: string;
      ok: false;
      error: string;
    };

type ServerToClientFrame =
  | { kind: "progress"; progress: OutgoingProgress }
  | { kind: "callback_req"; id: string; callback: "request_secret"; request: SecretInputRequest }
  | { kind: "callback_req"; id: string; callback: "request_input"; request: RequestInputRequest }
  | { kind: "result"; ok: true; message: OutgoingMessage }
  | { kind: "result"; ok: false; error: string };

function createLineReader(
  socket: Socket,
  onFrame: (frame: unknown) => void,
  onError: (error: Error) => void,
): void {
  let parts: string[] = [];
  let lineBytes = 0;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const end = newline === -1 ? chunk.length : newline;
      const segment = chunk.slice(offset, end);
      const segBytes = Buffer.byteLength(segment, "utf8");
      if (lineBytes + segBytes > MAX_FRAME_BYTES) {
        onError(new Error("本地控制面消息超过最大长度限制。"));
        socket.destroy();
        return;
      }
      if (segment.length > 0) {
        parts.push(segment);
        lineBytes += segBytes;
      }
      if (newline === -1) return;
      const line = parts.join("").trim();
      parts = [];
      lineBytes = 0;
      if (line) {
        try {
          onFrame(JSON.parse(line) as unknown);
        } catch {
          onError(new Error("本地控制面消息 JSON 格式无效。"));
          socket.destroy();
          return;
        }
      }
      offset = newline + 1;
    }
  });
}

function sendFrame(socket: Socket, frame: ClientToServerFrame | ServerToClientFrame): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`${JSON.stringify(frame)}\n`);
  }
}

async function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const conn = createConnection(socketPath);
    let settled = false;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      resolveProbe(alive);
    };
    const timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS);
    timer.unref?.();
    conn.once("connect", () => {
      clearTimeout(timer);
      done(true);
    });
    conn.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

function safeCompareToken(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface LocalControlServerOptions {
  dataDir: string;
  service: CoreService;
  isolationMode: "none" | "os-user";
  /** 可选覆盖控制面自身 UID/GID（仅用于跨平台非 root 测试）。 */
  ownerUid?: number;
  ownerGid?: number;
  /** 可选自定义日志，默认忽略常规调试信息。 */
  onLog?: (line: string) => void;
}

interface ObservedUserSnapshot {
  status: string;
  osKey: string;
  identities: Set<string>;
}

async function assertSafeOwnedPath(
  targetPath: string,
  expectedKind: "dir" | "file",
  expectedUid: number,
  options: { allowMissing?: boolean } = {},
): Promise<boolean> {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if (options.allowMissing && (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`安全拒绝：本地控制面路径是符号链接 (${targetPath})。`);
  }
  if (expectedKind === "dir" ? !info.isDirectory() : !info.isFile()) {
    throw new Error(`安全拒绝：本地控制面路径类型无效 (${targetPath})。`);
  }
  if (process.platform !== "win32" && info.uid !== expectedUid) {
    throw new Error(`安全拒绝：路径 ${targetPath} 属主 (uid=${info.uid}) 与控制面进程 (uid=${expectedUid}) 不一致。`);
  }
  return true;
}

export class LocalControlServer {
  readonly paths: LocalControlPaths;
  private server: Server | null = null;
  private watcher: FSWatcher | null = null;
  private watchDebounce: ReturnType<typeof setTimeout> | null = null;
  private readonly tokensByUid = new Map<number, TokenEntry>();
  private readonly activeSockets = new Set<Socket>();
  private readonly observedUsers = new Map<string, ObservedUserSnapshot>();
  private hasObservedUsers = false;
  private syncChain = Promise.resolve();
  private started = false;
  private stopping = false;
  private readonly ownerUid: number;
  private readonly ownerGid: number;
  private readonly processUid: number;

  constructor(private readonly options: LocalControlServerOptions) {
    this.paths = resolveLocalControlPaths(options.dataDir);
    this.processUid = typeof process.getuid === "function" ? process.getuid() : 0;
    this.ownerUid = options.ownerUid ?? this.processUid;
    this.ownerGid = options.ownerGid ?? (typeof process.getgid === "function" ? process.getgid() : 0);
  }

  async start(): Promise<void> {
    if (this.started || process.platform === "win32") return;
    this.stopping = false;

    if (await probeSocketAlive(this.paths.socketPath)) {
      throw new Error(`同数据目录已有另一个 di daemon 正在监听本地控制面 (${this.paths.socketPath})。`);
    }

    const baseDir = resolve(this.options.dataDir);
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    await assertSafeOwnedPath(baseDir, "dir", this.processUid);

    if (await assertSafeOwnedPath(this.paths.runDir, "dir", this.processUid, { allowMissing: true })) {
      // 清空遗留 tokensDir，避免控制面操作之前被普通用户持有的目录（防止符号链接 TOCTOU）
      await rm(this.paths.tokensDir, { recursive: true, force: true });
    }
    await mkdir(this.paths.tokensDir, { recursive: true, mode: 0o711 });
    await assertSafeOwnedPath(this.paths.runDir, "dir", this.processUid);
    await assertSafeOwnedPath(this.paths.tokensDir, "dir", this.processUid);

    if (this.options.isolationMode === "os-user") {
      // 先锁定敏感子路径再开放 dataDir 仅穿越权限 (0711)，任何权限收紧失败均 fail-closed
      const configDir = join(baseDir, "config");
      if (await assertSafeOwnedPath(configDir, "dir", this.processUid, { allowMissing: true })) {
        await chmod(configDir, 0o700);
      }
      const usersFile = join(baseDir, "users.json");
      if (await assertSafeOwnedPath(usersFile, "file", this.processUid, { allowMissing: true })) {
        await chmod(usersFile, 0o600);
      }
      const legacyHomesDir = join(baseDir, "homes");
      if (await assertSafeOwnedPath(legacyHomesDir, "dir", this.processUid, { allowMissing: true })) {
        await chmod(legacyHomesDir, 0o700);
      }
      await chmod(this.paths.runDir, 0o711);
      await chmod(this.paths.tokensDir, 0o711);
      await chmod(baseDir, 0o711);
    } else {
      await chmod(this.paths.runDir, 0o700);
      await chmod(this.paths.tokensDir, 0o700);
    }

    await rm(this.paths.socketPath, { force: true }).catch(() => undefined);
    await this.syncTokens();

    const server = createServer((socket) => {
      this.handleConnection(socket);
    });

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(this.paths.socketPath, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
    } catch (error) {
      this.tokensByUid.clear();
      await rm(this.paths.tokensDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(this.paths.socketPath, { force: true }).catch(() => undefined);
      throw error;
    }
    this.server = server;

    await chmod(
      this.paths.socketPath,
      this.options.isolationMode === "os-user" ? 0o666 : 0o600,
    );

    // 在 none 与 os-user 模式下均监听 users.json：
    // 1) os-user 下自动签发/吊销每用户令牌；
    // 2) 两种模式下均感知外部 CLI 执行的 user disable/unbind/merge/bind-os 并即时终止在跑 runtime/Worker。
    try {
      this.watcher = watch(baseDir, (_event, filename) => {
        if (filename && filename !== "users.json" && !String(filename).startsWith("users.json")) return;
        if (this.watchDebounce) clearTimeout(this.watchDebounce);
        this.watchDebounce = setTimeout(() => {
          this.watchDebounce = null;
          void this.syncTokens().catch(() => undefined);
        }, 150);
        this.watchDebounce.unref?.();
      });
      this.watcher.unref?.();
    } catch {
      // 某些只读或特殊文件系统不支持 fs.watch，仍可通过 onProvisioned / SIGHUP 刷新
    }

    this.started = true;
  }

  /** 按当前 users.json 幂等同步每用户 0400 令牌并感知外部管理变更（禁用/解绑/合并即时终止 runtime）。 */
  async syncTokens(): Promise<void> {
    if (this.stopping) return;
    this.syncChain = this.syncChain.then(() => this.syncTokensInternal()).catch((error) => {
      this.options.onLog?.(`同步本地令牌失败: ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.syncChain;
  }

  private async syncTokensInternal(): Promise<void> {
    if (this.stopping) return;
    const users = await this.options.service.identity.listUsers();
    const identities = await this.options.service.identity.listIdentities();

    const identitiesByUser = new Map<string, Set<string>>();
    for (const item of identities) {
      const set = identitiesByUser.get(item.userId) ?? new Set<string>();
      set.add(`${item.platform}:${item.channelInstanceId}:${item.platformUserId}`);
      identitiesByUser.set(item.userId, set);
    }

    const nextObserved = new Map<string, ObservedUserSnapshot>();
    for (const user of users) {
      const osKey = user.osUser
        ? `${user.osUser.uid}:${user.osUser.gid}:${user.osUser.username}:${user.osUser.homeDir}:${user.osUser.managed}`
        : "";
      nextObserved.set(user.userId, {
        status: user.status,
        osKey,
        identities: identitiesByUser.get(user.userId) ?? new Set(),
      });
    }

    if (this.hasObservedUsers) {
      const toTerminate = new Set<string>();
      for (const [userId, prev] of this.observedUsers) {
        const next = nextObserved.get(userId);
        if (!next) {
          toTerminate.add(userId);
          continue;
        }
        if (prev.status !== "disabled" && next.status === "disabled") {
          toTerminate.add(userId);
          continue;
        }
        if (prev.osKey && prev.osKey !== next.osKey) {
          toTerminate.add(userId);
          continue;
        }
        for (const idKey of prev.identities) {
          if (!next.identities.has(idKey)) {
            toTerminate.add(userId);
            break;
          }
        }
      }
      for (const userId of toTerminate) {
        await this.options.service.admin.terminateUserRuntime(userId).catch((error) => {
          this.options.onLog?.(`终止已变更用户 ${userId} runtime 失败: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    this.observedUsers.clear();
    for (const [userId, snap] of nextObserved) {
      this.observedUsers.set(userId, snap);
    }
    this.hasObservedUsers = true;

    const desired = new Map<number, { uid: number; gid: number; isControlOwner: boolean; userId?: string }>();
    desired.set(this.ownerUid, {
      uid: this.ownerUid,
      gid: this.ownerGid,
      isControlOwner: true,
    });

    if (this.options.isolationMode === "os-user") {
      for (const user of users) {
        // 仅为已显式绑定的真实宿主机用户 (managed: false) 签发令牌；
        // 绝不为 di_* 托管 Worker 账号 (managed: true) 签发，彻底封堵降权 Worker 回调控制面路径。
        if (user.status !== "active" || !user.osUser || user.osUser.managed) continue;
        if (user.osUser.uid <= 0 || user.osUser.uid === this.ownerUid) continue;
        desired.set(user.osUser.uid, {
          uid: user.osUser.uid,
          gid: user.osUser.gid,
          isControlOwner: false,
          userId: user.userId,
        });
      }
    }

    // 吊销不再有效的 UID 令牌
    for (const [uid] of this.tokensByUid) {
      if (!desired.has(uid)) {
        this.tokensByUid.delete(uid);
        await rm(join(this.paths.tokensDir, String(uid)), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    // 清理上次遗留的未知目录
    try {
      const entries = await readdir(this.paths.tokensDir);
      for (const name of entries) {
        const parsed = Number(name);
        if (!Number.isInteger(parsed) || !desired.has(parsed)) {
          await rm(join(this.paths.tokensDir, name), { recursive: true, force: true }).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }

    // 为有效 UID 签发或更新元数据（已有令牌保持稳定，避免并发请求失效）
    for (const [uid, spec] of desired) {
      const existing = this.tokensByUid.get(uid);
      if (existing && existing.gid === spec.gid && existing.isControlOwner === spec.isControlOwner) {
        existing.userId = spec.userId;
        continue;
      }
      const token = existing?.token ?? randomBytes(32).toString("hex");
      const entry: TokenEntry = { ...spec, token };
      await this.writeTokenFile(entry);
      this.tokensByUid.set(uid, entry);
    }
  }

  private async writeTokenFile(entry: TokenEntry): Promise<void> {
    // 安全写入：run/tokens/<uid> 目录保持 root 独占 (0711)，仅内部 token 文件属主为目标 UID (0400)。
    // 普通用户只能穿越目录读取自身 token，无法在目录内建子目录或替换符号链接，彻底杜绝 root rm 时的 TOCTOU。
    const dir = join(this.paths.tokensDir, String(entry.uid));
    const targetFile = join(dir, "token");
    const stageFile = join(this.paths.tokensDir, `.stage-${entry.uid}-${randomUUID()}`);
    const dirMode = this.options.isolationMode === "os-user" ? 0o711 : 0o700;
    try {
      await mkdir(dir, { recursive: true, mode: dirMode });
      await chmod(dir, dirMode);
      await writeFile(stageFile, `${entry.token}\n`, { encoding: "utf8", mode: 0o400 });
      await chmod(stageFile, 0o400);
      if (this.ownerUid === 0 && entry.uid !== 0) {
        await chown(stageFile, entry.uid, entry.gid);
      }
      await rename(stageFile, targetFile);
    } catch (error) {
      await rm(stageFile, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private authenticate(presentedToken: string): TokenEntry | undefined {
    if (!presentedToken || presentedToken.length < 32) return undefined;
    for (const entry of this.tokensByUid.values()) {
      if (safeCompareToken(presentedToken, entry.token)) return entry;
    }
    return undefined;
  }

  private async resolveCallerUser(caller: TokenEntry, targetUser?: string): Promise<UserRecord> {
    const requested = targetUser?.trim();
    if (!caller.isControlOwner) {
      const selfUser = await this.options.service.identity.findUserByOsUid(caller.uid);
      if (!selfUser) {
        throw new Error("当前 Linux 用户已解绑，无法执行 di ask。");
      }
      if (selfUser.status === "disabled") {
        throw new Error("当前账号已被管理员禁用。如有疑问，请联系服务管理员。");
      }
      if (requested) {
        let resolved: UserRecord | undefined;
        try {
          resolved = await this.options.service.identity.resolveUserReference(requested);
        } catch {
          resolved = undefined;
        }
        if (!resolved || resolved.userId !== selfUser.userId) {
          throw new Error("无权限：普通 Linux 用户只能以自身角色执行 di ask，不能通过 --user 切换其他用户。");
        }
      }
      return selfUser;
    }

    if (requested) {
      return this.options.service.identity.resolveUserReference(requested);
    }
    return this.options.service.getLocalUser();
  }

  private handleConnection(socket: Socket): void {
    if (this.activeSockets.size >= MAX_CONCURRENT_SOCKETS) {
      sendFrame(socket, { kind: "result", ok: false, error: "本地控制面并发连接数已达上限，请稍后重试。" });
      socket.end();
      return;
    }
    this.activeSockets.add(socket);
    const pendingCallbacks = new Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>();
    let handledAsk = false;
    const handshakeTimer = setTimeout(() => {
      if (!handledAsk && !socket.destroyed) {
        sendFrame(socket, { kind: "result", ok: false, error: "本地控制面等待请求超时。" });
        socket.destroy();
      }
    }, 15_000);
    handshakeTimer.unref?.();

    const failPendingCallbacks = (reason: string) => {
      clearTimeout(handshakeTimer);
      for (const pending of pendingCallbacks.values()) {
        pending.reject(new Error(reason));
      }
      pendingCallbacks.clear();
    };

    socket.once("close", () => {
      this.activeSockets.delete(socket);
      failPendingCallbacks("本地客户端连接已断开。");
    });
    socket.once("error", () => failPendingCallbacks("本地客户端连接异常。"));

    const requestClientCallback = (
      callback: "request_secret" | "request_input",
      request: SecretInputRequest | RequestInputRequest,
    ): Promise<string> => {
      if (socket.destroyed) return Promise.reject(new Error("本地客户端连接已断开。"));
      const id = `cb_${randomUUID()}`;
      return new Promise<string>((resolveCb, rejectCb) => {
        pendingCallbacks.set(id, { resolve: resolveCb, reject: rejectCb });
        if (callback === "request_secret") {
          sendFrame(socket, { kind: "callback_req", id, callback, request: request as SecretInputRequest });
        } else {
          sendFrame(socket, { kind: "callback_req", id, callback, request: request as RequestInputRequest });
        }
      });
    };

    createLineReader(
      socket,
      (raw) => {
        const frame = raw as ClientToServerFrame;
        if (frame.kind === "callback_res" && typeof frame.id === "string") {
          const pending = pendingCallbacks.get(frame.id);
          if (!pending) return;
          pendingCallbacks.delete(frame.id);
          if (frame.ok) pending.resolve(String(frame.value ?? ""));
          else pending.reject(new Error(String(frame.error || "客户端取消了输入。")));
          return;
        }

        if (frame.kind !== "ask" || handledAsk) return;
        handledAsk = true;
        clearTimeout(handshakeTimer);

        void (async () => {
          try {
            const caller = this.authenticate(String(frame.token ?? ""));
            if (!caller) {
              throw new Error("本地控制面认证失败，请确认服务正在运行且当前 Linux 用户已授权。");
            }
            const user = await this.resolveCallerUser(caller, typeof frame.targetUser === "string" ? frame.targetUser : undefined);
            const context: PlatformRequestContext = {
              onProgress: async (progress) => {
                sendFrame(socket, { kind: "progress", progress });
              },
              requestSecret: (request) => requestClientCallback("request_secret", request),
              requestInput: (request) => requestClientCallback("request_input", request),
            };
            const message = await this.options.service.executeAsk({
              user,
              text: String(frame.text ?? ""),
              attachments: Array.isArray(frame.attachments) ? frame.attachments : undefined,
              model: typeof frame.model === "string" ? frame.model : undefined,
              thinking: typeof frame.thinking === "string" ? frame.thinking : undefined,
              ephemeral: Boolean(frame.ephemeral),
              allowAdmin: caller.isControlOwner,
              context,
            });
            sendFrame(socket, { kind: "result", ok: true, message });
          } catch (error) {
            sendFrame(socket, {
              kind: "result",
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            socket.end();
          }
        })();
      },
      (error) => {
        sendFrame(socket, { kind: "result", ok: false, error: error.message });
        socket.end();
      },
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    await this.syncChain.catch(() => undefined);
    if (this.server) {
      const server = this.server;
      this.server = null;
      for (const socket of this.activeSockets) {
        socket.destroy();
      }
      this.activeSockets.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    this.tokensByUid.clear();
    this.observedUsers.clear();
    this.hasObservedUsers = false;
    await rm(this.paths.socketPath, { force: true }).catch(() => undefined);
    await rm(this.paths.tokensDir, { recursive: true, force: true }).catch(() => undefined);
    this.started = false;
  }
}

export interface LocalControlAskRequest {
  dataDir: string;
  targetUser?: string;
  text: string;
  attachments?: IncomingAttachment[];
  model?: string;
  thinking?: string;
  ephemeral?: boolean;
  context?: PlatformRequestContext;
}

export type LocalControlAskOutcome =
  | { handled: true; message: OutgoingMessage }
  | { handled: false; reason: "unavailable" };

function currentUsernameHint(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER || "当前用户";
  }
}

/**
 * 尝试通过运行中的控制面本地 Unix Socket 执行 `di ask`：
 * - 若本地控制面未运行，返回 `{ handled: false, reason: "unavailable" }` 供调用方决定降级路径；
 * - 若本地控制面在线但当前 Linux UID 尚未绑定 DI 账号，直接给出明确指引并报错；
 * - 若认证通过，则在同一套控制面 + os-user 隔离 Worker 中执行并返回结果。
 */
export async function tryAskViaLocalControl(request: LocalControlAskRequest): Promise<LocalControlAskOutcome> {
  if (process.platform === "win32") return { handled: false, reason: "unavailable" };
  const { socketPath } = resolveLocalControlPaths(request.dataDir);
  if (!(await probeSocketAlive(socketPath))) {
    return { handled: false, reason: "unavailable" };
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const tokenPath = tokenFilePathForUid(request.dataDir, uid);
  let token: string;
  try {
    token = (await readFile(tokenPath, "utf8")).trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EACCES") {
      const username = currentUsernameHint();
      throw new Error(
        [
          `当前 Linux 用户 ${username} (uid=${uid}) 尚未绑定到 DI 账号，无法访问控制面服务。`,
          `请由管理员执行以下任一命令授权：`,
          `  - 绑定已有渠道用户：di admin user bind-os <userId> ${username}`,
          `  - 新建纯终端用户：  di admin user add-os ${username}`,
        ].join("\n"),
      );
    }
    throw error;
  }

  return new Promise<LocalControlAskOutcome>((resolveOutcome, rejectOutcome) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (error?: Error, message?: OutgoingMessage) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) rejectOutcome(error);
      else resolveOutcome({ handled: true, message: message! });
    };

    socket.once("error", (error) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (!settled && (code === "ENOENT" || code === "ECONNREFUSED")) {
        settled = true;
        resolveOutcome({ handled: false, reason: "unavailable" });
        return;
      }
      finish(new Error(`连接本地控制面失败: ${error.message}`));
    });

    let resultReceived = false;
    socket.once("close", () => {
      if (!settled && !resultReceived) finish(new Error("本地控制面在返回结果前已关闭连接。"));
    });

    let progressChain = Promise.resolve();
    createLineReader(
      socket,
      (raw) => {
        const frame = raw as ServerToClientFrame;
        if (frame.kind === "progress" && frame.progress) {
          progressChain = progressChain
            .then(() => request.context?.onProgress?.(frame.progress))
            .catch(() => undefined);
          return;
        }
        if (frame.kind === "callback_req" && typeof frame.id === "string") {
          const id = frame.id;
          void (async () => {
            try {
              if (frame.callback === "request_secret") {
                if (!request.context?.requestSecret) {
                  throw new Error("当前 CLI 不支持交互式秘密输入。");
                }
                const value = await request.context.requestSecret(frame.request as SecretInputRequest);
                sendFrame(socket, { kind: "callback_res", id, ok: true, value });
              } else if (frame.callback === "request_input") {
                if (!request.context?.requestInput) {
                  throw new Error("当前 CLI 不支持交互式认证输入。");
                }
                const value = await request.context.requestInput(frame.request as RequestInputRequest);
                sendFrame(socket, { kind: "callback_res", id, ok: true, value });
              } else {
                throw new Error("未知的控制面回调类型。");
              }
            } catch (error) {
              sendFrame(socket, {
                kind: "callback_res",
                id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          })();
          return;
        }
        if (frame.kind === "result") {
          resultReceived = true;
          void progressChain.finally(() => {
            if (frame.ok) {
              finish(undefined, frame.message);
            } else {
              finish(new Error(frame.error || "本地控制面执行失败。"));
            }
          });
        }
      },
      (error) => finish(error),
    );

    socket.once("connect", () => {
      sendFrame(socket, {
        kind: "ask",
        id: randomUUID(),
        token,
        ...(request.targetUser ? { targetUser: request.targetUser } : {}),
        text: request.text,
        ...(request.attachments?.length ? { attachments: request.attachments } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.thinking ? { thinking: request.thinking } : {}),
        ...(request.ephemeral ? { ephemeral: true } : {}),
      });
    });
  });
}

/** 供测试或工具在关闭前确保父目录存在。 */
export function localControlRunDir(dataDir: string): string {
  return dirname(resolveLocalControlPaths(dataDir).socketPath);
}
