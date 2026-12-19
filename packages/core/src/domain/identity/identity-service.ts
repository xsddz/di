/**
 * IdentityService：渠道应用内身份映射到内部 user_id。
 *
 * - users: 内部用户，完整 Home、会话和配置跟随不可变 userId
 * - identities: platform + channelInstanceId + platformUserId 唯一
 * - accountName: 当前应用内用户自定义的 Home/账号显示名，不直接作为磁盘路径
 * - 跨进程感知：基于文件 stat 指纹（mtimeMs/size/ino）检测外部 CLI 变更并自动重新加载
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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

function newUserId(): string {
  return `u_${randomBytes(3).toString("hex")}`;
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
    await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, this.storePath);
    this.store = store;
    this.storeVersion = await this.diskVersion();
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations;
    let release!: () => void;
    this.mutations = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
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
  ): Promise<ResolvedIdentity> {
    const store = await this.load();
    const instanceId = channelInstanceId.trim();
    if (!instanceId) throw new Error("channelInstanceId 不能为空。");
    let identity = store.identities.find(
      (item) => item.platform === platform && item.channelInstanceId === instanceId && item.platformUserId === platformUserId,
    );
    if (identity) {
      const user = store.users.find((item) => item.userId === identity!.userId);
      if (user) return { user, identity };
      identity.userId = newUserId();
      const fresh: UserRecord = {
        userId: identity.userId,
        displayName: displayName ?? platformUserId,
        isAdmin: false,
        status: "active",
        createdAt: Date.now(),
      };
      store.users.push(fresh);
      await this.persist(store);
      return { user: fresh, identity };
    }

    const user: UserRecord = {
      userId: newUserId(),
      displayName: displayName ?? platformUserId,
      isAdmin: false,
      status: "active",
      createdAt: Date.now(),
    };
    identity = { platform, channelInstanceId: instanceId, platformUserId, unionId, userId: user.userId };
    store.users.push(user);
    store.identities.push(identity);
    await this.persist(store);
    return { user, identity };
  }

  async resolveIdentityOrCreate(
    platform: string,
    channelInstanceId: string,
    platformUserId: string,
    displayName?: string,
    unionId?: string,
  ): Promise<ResolvedIdentity> {
    return this.exclusive(() => this.resolveIdentityOrCreateUnlocked(platform, channelInstanceId, platformUserId, displayName, unionId));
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
      const store = await this.load();
      const duplicate = store.identities.find((identity) =>
        identity !== resolved.identity &&
        identity.platform === platform &&
        identity.channelInstanceId === channelInstanceId.trim() &&
        identity.accountName?.toLowerCase() === normalized.toLowerCase(),
      );
      if (duplicate) throw new Error(`账号名称已被当前应用中的其他用户使用: ${normalized}`);
      resolved.identity.accountName = normalized;
      await this.persist(store);
      return resolved;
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
      const store = await this.load();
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
          other !== target &&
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
        updatedIdentities: targets.map((item) => ({ ...item })),
      };
    });
  }

  /** 解绑指定内部用户的渠道身份（保留历史 userId 与家目录，渠道用户下次发消息可重新 /init）。 */
  async unbindIdentities(
    userId: string,
    filter?: { platform?: string; channelInstanceId?: string },
  ): Promise<{ removedIdentities: IdentityRecord[] }> {
    return this.exclusive(async () => {
      const store = await this.load();
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      const removed: IdentityRecord[] = [];
      const kept: IdentityRecord[] = [];
      for (const item of store.identities) {
        const matches =
          item.userId === userId &&
          (!filter?.platform || item.platform === filter.platform) &&
          (!filter?.channelInstanceId || item.channelInstanceId === filter.channelInstanceId);
        if (matches) removed.push({ ...item });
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
    return (await this.load()).users.map((user) => ({ ...user }));
  }

  async listIdentities(): Promise<IdentityRecord[]> {
    return (await this.load()).identities.map((identity) => ({ ...identity }));
  }

  async findUser(userId: string): Promise<UserRecord | undefined> {
    const found = (await this.load()).users.find((user) => user.userId === userId);
    return found ? { ...found } : undefined;
  }

  async setAdmin(userId: string, isAdmin: boolean): Promise<void> {
    await this.exclusive(async () => {
      const store = await this.load();
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      user.isAdmin = isAdmin;
      await this.persist(store);
    });
  }

  async setStatus(userId: string, status: "active" | "disabled"): Promise<void> {
    await this.exclusive(async () => {
      const store = await this.load();
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      user.status = status;
      await this.persist(store);
    });
  }

  async setOsUser(userId: string, osUser: OsUserBinding): Promise<UserRecord> {
    if (!Number.isInteger(osUser.uid) || osUser.uid <= 0) {
      throw new Error(`不允许绑定 root 或无效 UID: ${osUser.uid}`);
    }
    if (!Number.isInteger(osUser.gid) || osUser.gid < 0) {
      throw new Error(`无效 GID: ${osUser.gid}`);
    }
    if (!osUser.username.trim() || !osUser.homeDir.trim()) {
      throw new Error("Linux 用户名与家目录不能为空。");
    }
    return this.exclusive(async () => {
      const store = await this.load();
      const user = store.users.find((item) => item.userId === userId);
      if (!user) throw new Error(`用户不存在: ${userId}`);
      const conflict = store.users.find(
        (other) => other.userId !== userId && other.osUser?.username === osUser.username,
      );
      if (conflict) {
        throw new Error(`Linux 用户 ${osUser.username} 已绑定到其他 DI 用户 (${conflict.userId})。`);
      }
      user.osUser = { ...osUser };
      await this.persist(store);
      return { ...user, osUser: { ...osUser } };
    });
  }

  async mergeUsers(fromUserId: string, toUserId: string): Promise<void> {
    await this.exclusive(async () => {
      const store = await this.load();
      if (fromUserId === toUserId) throw new Error("不能合并到自身");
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
