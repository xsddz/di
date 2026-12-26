/**
 * IdentityService：渠道应用内身份映射到内部 user_id。
 *
 * - users: 内部用户，完整 Home、会话和配置跟随不可变 userId
 * - identities: platform + channelInstanceId + platformUserId 唯一
 * - accountName: 当前应用内用户自定义的 Home/账号显示名，不直接作为磁盘路径
 * - 跨进程感知：基于文件 stat 指纹（mtimeMs/size/ino）检测外部 CLI 变更并自动重新加载
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

export interface OsUserBinding {
  username: string;
  uid: number;
  gid: number;
  homeDir: string;
  /** true 表示由 DI 自动创建并管理，false 表示绑定宿主机既有 Linux 用户。 */
  managed: boolean;
}

export interface UserRecord {
  userId: string;
  displayName: string;
  isAdmin: boolean;
  status: "active" | "disabled";
  createdAt: number;
  /** 可选：Linux 系统用户隔离模式下的真实 OS 用户绑定。 */
  osUser?: OsUserBinding;
}

export interface IdentityRecord {
  platform: string;
  channelInstanceId: string;
  platformUserId: string;
  unionId?: string;
  /** 应用实例内唯一；undefined 表示尚未完成首次初始化。 */
  accountName?: string;
  userId: string;
}

interface StoreShape {
  users: UserRecord[];
  identities: IdentityRecord[];
}

export interface ResolvedIdentity {
  user: UserRecord;
  identity: IdentityRecord;
}

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;

function cloneUser(user: UserRecord): UserRecord {
  return { ...user, ...(user.osUser ? { osUser: { ...user.osUser } } : {}) };
}

function cloneIdentity(identity: IdentityRecord): IdentityRecord {
  return { ...identity };
}

function cloneStore(store: StoreShape): StoreShape {
  return {
    users: store.users.map(cloneUser),
    identities: store.identities.map(cloneIdentity),
  };
}

function newUserId(existing?: Set<string>): string {
  for (let i = 0; i < 16; i++) {
    const id = `u_${randomBytes(3).toString("hex")}`;
    if (!existing?.has(id)) return id;
  }
  return `u_${randomBytes(6).toString("hex")}`;
}

function normalizeOsBinding(osUser: OsUserBinding): OsUserBinding {
  if (!Number.isInteger(osUser.uid) || osUser.uid <= 0) {
    throw new Error(`不允许绑定 root 或无效 UID: ${osUser.uid}`);
  }
  if (!Number.isInteger(osUser.gid) || osUser.gid <= 0) {
    throw new Error(`不允许绑定 root 组或无效 GID: ${osUser.gid}`);
  }
  const username = osUser.username.trim();
  const rawHomeDir = osUser.homeDir.trim();
  if (!username || !rawHomeDir) {
    throw new Error("Linux 用户名与家目录不能为空。");
  }
  if (!isAbsolute(rawHomeDir)) {
    throw new Error(`Linux 用户家目录必须是绝对路径: ${rawHomeDir}`);
  }
  const homeDir = resolve(rawHomeDir);
  return {
    username,
    uid: osUser.uid,
    gid: osUser.gid,
    homeDir,
    managed: Boolean(osUser.managed),
  };
}

function normalizeAccountName(accountName: string): string {
  const normalized = accountName.trim().normalize("NFKC");
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{1,31}$/u.test(normalized)) {
    throw new Error("账号名称须为 2–32 个字母、数字、点、下划线或连字符，并以字母或数字开头。");
  }
  return normalized;
}

export class IdentityService {
  private store: StoreShape | null = null;
  private storeVersion: string | null = null;
  private mutations = Promise.resolve();

  constructor(private readonly storePath: string) {}

  private async diskVersion(): Promise<string> {
    try {
      const info = await stat(this.storePath);
      return `${info.mtimeMs}:${info.size}:${info.ino}`;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
      throw error;
    }
  }

  private async load(): Promise<StoreShape> {
    const version = await this.diskVersion();
    if (this.store && this.storeVersion === version) return this.store;
    if (version === "missing") {
      this.store = { users: [], identities: [] };
      this.storeVersion = "missing";
      return this.store;
    }
    const raw = await readFile(this.storePath, "utf-8");
    let parsed: Partial<StoreShape>;
    try {
      parsed = JSON.parse(raw) as Partial<StoreShape>;
    } catch (error) {
      throw new Error(`用户身份文件 JSON 解析失败 (${this.storePath}): ${error instanceof Error ? error.message : String(error)}`);
    }
    this.store = {
      users: (parsed.users ?? []).map((user) => ({ ...user, status: user.status ?? "active" })),
      identities: parsed.identities ?? [],
    };
    this.storeVersion = version;
    return this.store;
  }

  private async persist(store: StoreShape): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, this.storePath);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    this.store = cloneStore(store);
    this.storeVersion = await this.diskVersion();
  }

  private async withFileLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.storePath), { recursive: true });
    const lockPath = `${this.storePath}.lock`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let lockIno: number | undefined;
    while (!handle) {
      try {
        handle = await open(lockPath, "wx", 0o600);
        await handle.writeFile(`${process.pid}:${Date.now()}\n`, "utf8").catch(() => undefined);
        lockIno = (await handle.stat().catch(() => undefined))?.ino;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") throw error;
        if (Date.now() >= deadline) {
          throw new Error(`等待用户身份文件锁超时 (${lockPath})。`);
        }
        try {
          const info = await lstat(lockPath);
          if (info.isSymbolicLink() || Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            // 先原子 rename 移走陈旧锁再 unlink，避免多进程并发误删刚创建的新锁
            const staleTarget = `${lockPath}.stale.${randomUUID()}`;
            await rename(lockPath, staleTarget)
              .then(() => unlink(staleTarget).catch(() => undefined))
              .catch(() => undefined);
          }
        } catch {
          // 锁刚释放或无法访问，按统一退避等待后重试直到 deadline
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`等待用户身份文件锁超时 (${lockPath})。`);
        }
        await new Promise((r) => setTimeout(r, Math.min(25, remaining)));
      }
    }
    try {
      return await operation();
    } finally {
      await handle.close().catch(() => undefined);
      try {
        const current = await lstat(lockPath);
        if (lockIno === undefined || current.ino === lockIno) {
          await unlink(lockPath).catch(() => undefined);
        }
      } catch {
        // 锁已不存在
      }
    }
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations;
    let release!: () => void;
    this.mutations = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this.withFileLock(operation);
    } finally {
      release();
    }
  }

  private async resolveIdentityOrCreateUnlocked(
    platform: string,
    channelInstanceId: string,
    platformUserId: string,
    displayName?: string,
    unionId?: string,
  ): Promise<{ store: StoreShape; user: UserRecord; identity: IdentityRecord }> {
    const store = cloneStore(await this.load());
    const instanceId = channelInstanceId.trim();
    if (!instanceId) throw new Error("channelInstanceId 不能为空。");
    const existingIds = new Set(store.users.map((item) => item.userId));
    let identity = store.identities.find(
      (item) => item.platform === platform && item.channelInstanceId === instanceId && item.platformUserId === platformUserId,
    );
    if (identity) {
      const user = store.users.find((item) => item.userId === identity!.userId);
      if (user) return { store, user, identity };
      identity.userId = newUserId(existingIds);
      const fresh: UserRecord = {
        userId: identity.userId,
        displayName: displayName ?? platformUserId,
        isAdmin: false,
        status: "active",
        createdAt: Date.now(),
      };
      store.users.push(fresh);
      await this.persist(store);
      return { store, user: fresh, identity };
    }

    const user: UserRecord = {
      userId: newUserId(existingIds),
      displayName: displayName ?? platformUserId,
      isAdmin: false,
      status: "active",
      createdAt: Date.now(),
    };
    identity = { platform, channelInstanceId: instanceId, platformUserId, unionId, userId: user.userId };
    store.users.push(user);
    store.identities.push(identity);
    await this.persist(store);
    return { store, user, identity };
  }

  async resolveIdentityOrCreate(
    platform: string,
    channelInstanceId: string,
    platformUserId: string,
    displayName?: string,
    unionId?: string,
  ): Promise<ResolvedIdentity> {
    return this.exclusive(async () => {
      const resolved = await this.resolveIdentityOrCreateUnlocked(platform, channelInstanceId, platformUserId, displayName, unionId);
      return { user: cloneUser(resolved.user), identity: cloneIdentity(resolved.identity) };
    });
  }

  async initializeAccount(
    platform: string,
    channelInstanceId: string,
    platformUserId: string,
    accountName: string,
  ): Promise<ResolvedIdentity> {
    const normalized = normalizeAccountName(accountName);
    return this.exclusive(async () => {
      const resolved = await this.resolveIdentityOrCreateUnlocked(platform, channelInstanceId, platformUserId);
      if (resolved.identity.accountName) {
        throw new Error(`当前账号已完成初始化（账号名称：${resolved.identity.accountName}），无需重复执行 /init。`);
      }
      const { store } = resolved;
      const duplicate = store.identities.find((identity) =>
        identity !== resolved.identity &&
        identity.platform === platform &&
        identity.channelInstanceId === channelInstanceId.trim() &&
        identity.accountName?.toLowerCase() === normalized.toLowerCase(),
      );
      if (duplicate) throw new Error(`账号名称已被当前应用中的其他用户使用: ${normalized}`);
      resolved.identity.accountName = normalized;
      await this.persist(store);
      return { user: cloneUser(resolved.user), identity: cloneIdentity(resolved.identity) };
    });
  }

  /** 修改指定内部用户的渠道账号名称（保留 userId、家目录与会话）。 */
  async renameAccount(
    userId: string,
    accountName: string,
    filter?: { platform?: string; channelInstanceId?: string },
  ): Promise<{ accountName: string; updatedIdentities: IdentityRecord[] }> {
    const normalized = normalizeAccountName(accountName);
    return this.exclusive(async () => {
      const store = cloneStore(await this.load());
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      const targets = store.identities.filter((item) =>
        item.userId === userId &&
        (!filter?.platform || item.platform === filter.platform) &&
        (!filter?.channelInstanceId || item.channelInstanceId === filter.channelInstanceId),
      );
      if (targets.length === 0) {
        throw new Error(
          filter?.channelInstanceId
            ? `用户 ${userId} 未绑定渠道实例 ${filter.platform ?? "*"}:${filter.channelInstanceId}。`
            : `用户 ${userId} 没有任何渠道身份绑定。`,
        );
      }
      for (const target of targets) {
        const duplicate = store.identities.find((other) =>
          other.userId !== userId &&
          other.platform === target.platform &&
          other.channelInstanceId === target.channelInstanceId &&
          other.accountName?.toLowerCase() === normalized.toLowerCase(),
        );
        if (duplicate) {
          throw new Error(`账号名称已被 ${target.platform}:${target.channelInstanceId} 中的其他用户使用: ${normalized}`);
        }
      }
      for (const target of targets) {
        target.accountName = normalized;
      }
      await this.persist(store);
      return {
        accountName: normalized,
        updatedIdentities: targets.map(cloneIdentity),
      };
    });
  }

  /** 解绑指定内部用户的渠道身份（保留历史 userId 与家目录，渠道用户下次发消息可重新 /init）。 */
  async unbindIdentities(
    userId: string,
    filter?: { platform?: string; channelInstanceId?: string },
  ): Promise<{ removedIdentities: IdentityRecord[] }> {
    return this.exclusive(async () => {
      const store = cloneStore(await this.load());
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      const removed: IdentityRecord[] = [];
      const kept: IdentityRecord[] = [];
      for (const item of store.identities) {
        const matches =
          item.userId === userId &&
          (!filter?.platform || item.platform === filter.platform) &&
          (!filter?.channelInstanceId || item.channelInstanceId === filter.channelInstanceId);
        if (matches) removed.push(cloneIdentity(item));
        else kept.push(item);
      }
      if (removed.length === 0) {
        throw new Error(
          filter?.channelInstanceId
            ? `用户 ${userId} 未绑定渠道实例 ${filter.platform ?? "*"}:${filter.channelInstanceId}。`
            : `用户 ${userId} 没有任何可解绑的渠道身份。`,
        );
      }
      store.identities = kept;
      await this.persist(store);
      return { removedIdentities: removed };
    });
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.load()).users.map(cloneUser);
  }

  async listIdentities(): Promise<IdentityRecord[]> {
    return (await this.load()).identities.map(cloneIdentity);
  }

  async findUser(userId: string): Promise<UserRecord | undefined> {
    const found = (await this.load()).users.find((user) => user.userId === userId);
    return found ? { ...found, ...(found.osUser ? { osUser: { ...found.osUser } } : {}) } : undefined;
  }

  /** 同步读取最近加载缓存中的 OS 用户家目录（用于冷启动/Worker 回收后回退路径解析）。 */
  getCachedOsHomeDir(userId: string): string | undefined {
    const found = this.store?.users.find((user) => user.userId === userId);
    return found?.osUser?.homeDir;
  }

  async findUserByOsUid(uid: number): Promise<UserRecord | undefined> {
    if (!Number.isInteger(uid) || uid <= 0) return undefined;
    const found = (await this.load()).users.find((user) => user.osUser?.uid === uid);
    return found ? { ...found, ...(found.osUser ? { osUser: { ...found.osUser } } : {}) } : undefined;
  }

  async findUserByOsUsername(username: string): Promise<UserRecord | undefined> {
    const target = username.trim();
    if (!target) return undefined;
    const found = (await this.load()).users.find((user) => user.osUser?.username === target);
    return found ? { ...found, ...(found.osUser ? { osUser: { ...found.osUser } } : {}) } : undefined;
  }

  /**
   * 统一解析用户引用，支持：
   * 1) 内部 userId（如 u_a8b0bc）
   * 2) 绑定的 Linux 用户名（如 di_a8b0bc / alice）
   * 3) 完整渠道身份（platform:instance:platformUserId，如 feishu:abc:ou_xxx）
   * 4) 实例限定账号名（instance:accountName，如 abc:alice）
   * 5) 账号名（accountName，不区分大小写；跨实例重名时返回消歧提示）
   */
  async resolveUserReference(reference: string): Promise<UserRecord> {
    const ref = reference.trim();
    if (!ref) throw new Error("用户标识不能为空。");
    const store = await this.load();
    const byId = new Map(store.users.map((u) => [u.userId, u]));
    const clone = (u: UserRecord): UserRecord => ({ ...u, ...(u.osUser ? { osUser: { ...u.osUser } } : {}) });

    const exactId = byId.get(ref);
    if (exactId) return clone(exactId);

    const exactOs = store.users.find((u) => u.osUser?.username === ref);
    if (exactOs) return clone(exactOs);

    const parts = ref.split(":");
    if (parts.length >= 3) {
      const [platform, instance, ...rest] = parts;
      const platformUserId = rest.join(":");
      const foundIdentity = store.identities.find(
        (id) => id.platform === platform && id.channelInstanceId === instance && id.platformUserId === platformUserId,
      );
      if (foundIdentity) {
        const user = byId.get(foundIdentity.userId);
        if (user) return clone(user);
      }
    }

    if (parts.length === 2) {
      const [instance, account] = parts;
      const lowerAccount = account!.toLowerCase();
      const matched = store.identities.filter(
        (id) => id.channelInstanceId === instance && id.accountName?.toLowerCase() === lowerAccount,
      );
      const uniqueUsers = [...new Set(matched.map((id) => id.userId))]
        .map((id) => byId.get(id))
        .filter((u): u is UserRecord => Boolean(u));
      if (uniqueUsers.length === 1) return clone(uniqueUsers[0]!);
      if (uniqueUsers.length > 1) {
        throw new Error(
          `用户标识 "${ref}" 匹配到多个用户，请使用具体 userId：\n${uniqueUsers.map((u) => `- ${u.userId} (${u.displayName})`).join("\n")}`,
        );
      }
    }

    const lowerRef = ref.toLowerCase();
    const accountMatches = store.identities.filter((id) => id.accountName?.toLowerCase() === lowerRef);
    const uniqueAccountUsers = [...new Set(accountMatches.map((id) => id.userId))]
      .map((id) => byId.get(id))
      .filter((u): u is UserRecord => Boolean(u));
    if (uniqueAccountUsers.length === 1) return clone(uniqueAccountUsers[0]!);
    if (uniqueAccountUsers.length > 1) {
      const candidates = accountMatches.map(
        (id) => `- ${id.userId} (${id.platform}:${id.channelInstanceId}:${id.accountName})`,
      );
      throw new Error(`账号名 "${ref}" 在多个实例中重名，请改用 userId 或 <实例>:<账号名>：\n${candidates.join("\n")}`);
    }

    throw new Error(`找不到用户 "${ref}"。可使用 di admin user list 查看可用 userId、账号名与 Linux 用户名。`);
  }

  /** 为宿主机已存在的普通 Linux 用户创建新的 DI 内部用户并绑定。 */
  async createUserWithOsBinding(osUser: OsUserBinding, displayName?: string): Promise<UserRecord> {
    const normalized = normalizeOsBinding(osUser);
    return this.exclusive(async () => {
      const store = cloneStore(await this.load());
      const conflict = store.users.find(
        (other) =>
          other.osUser?.username === normalized.username ||
          other.osUser?.uid === normalized.uid ||
          other.osUser?.homeDir === normalized.homeDir,
      );
      if (conflict) {
        throw new Error(`Linux 用户 ${normalized.username} (uid=${normalized.uid}) 已绑定到 DI 用户 (${conflict.userId})。`);
      }
      const user: UserRecord = {
        userId: newUserId(new Set(store.users.map((u) => u.userId))),
        displayName: displayName?.trim() || normalized.username,
        isAdmin: false,
        status: "active",
        createdAt: Date.now(),
        osUser: normalized,
      };
      store.users.push(user);
      await this.persist(store);
      return cloneUser(user);
    });
  }

  async setAdmin(userId: string, isAdmin: boolean): Promise<void> {
    await this.exclusive(async () => {
      const store = cloneStore(await this.load());
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      user.isAdmin = isAdmin;
      await this.persist(store);
    });
  }

  async setStatus(userId: string, status: "active" | "disabled"): Promise<void> {
    await this.exclusive(async () => {
      const store = cloneStore(await this.load());
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      user.status = status;
      await this.persist(store);
    });
  }

  async setOsUser(userId: string, osUser: OsUserBinding): Promise<UserRecord> {
    const normalized = normalizeOsBinding(osUser);
    return this.exclusive(async () => {
      const store = cloneStore(await this.load());
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      const conflict = store.users.find(
        (other) =>
          other.userId !== userId &&
          (other.osUser?.username === normalized.username ||
            other.osUser?.uid === normalized.uid ||
            other.osUser?.homeDir === normalized.homeDir),
      );
      if (conflict) {
        throw new Error(`Linux 用户 ${normalized.username} (uid=${normalized.uid}) 已绑定到其他 DI 用户 (${conflict.userId})。`);
      }
      user.osUser = normalized;
      await this.persist(store);
      return cloneUser(user);
    });
  }

  async mergeUsers(fromUserId: string, toUserId: string): Promise<void> {
    await this.exclusive(async () => {
      const store = cloneStore(await this.load());
      if (fromUserId === toUserId) throw new Error("不能合并到自身");
      if (!store.users.some((user) => user.userId === fromUserId)) throw new Error(`源用户不存在: ${fromUserId}`);
      if (!store.users.some((user) => user.userId === toUserId)) throw new Error(`目标用户不存在: ${toUserId}`);
      let moved = 0;
      for (const identity of store.identities) {
        if (identity.userId === fromUserId) {
          identity.userId = toUserId;
          moved++;
        }
      }
      store.users = store.users.filter((user) => user.userId !== fromUserId);
      await this.persist(store);
      if (moved === 0) console.warn(`警告: ${fromUserId} 没有任何身份绑定`);
    });
  }
}
