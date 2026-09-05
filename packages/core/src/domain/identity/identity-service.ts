/**
 * IdentityService：渠道应用内身份映射到内部 user_id。
 *
 * - users: 内部用户，完整 Home、会话和配置跟随不可变 userId
 * - identities: platform + channelInstanceId + platformUserId 唯一
 * - accountName: 当前应用内用户自定义的 Home/账号显示名，不直接作为磁盘路径
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface UserRecord {
  userId: string;
  displayName: string;
  isAdmin: boolean;
  status: "active" | "disabled";
  createdAt: number;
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

function normalizeInstanceId(value: string | undefined): string {
  return value?.trim() || "default";
}

export class IdentityService {
  private store: StoreShape | null = null;
  private writing = Promise.resolve();
  private mutations = Promise.resolve();

  constructor(private readonly storePath: string) {}

  private async load(): Promise<StoreShape> {
    if (this.store) return this.store;
    try {
      const raw = await readFile(this.storePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<StoreShape>;
      this.store = {
        users: (parsed.users ?? []).map((user) => ({ ...user, status: user.status ?? "active" })),
        identities: (parsed.identities ?? []).map((identity) => {
          const legacy = !identity.channelInstanceId;
          return {
            ...identity,
            channelInstanceId: normalizeInstanceId(identity.channelInstanceId),
            // 旧版本飞书身份已经正常使用过；迁移为保证唯一的内部名称，避免升级后要求重新初始化。
            accountName: identity.accountName ?? (legacy && identity.platform === "feishu" ? identity.userId : undefined),
          };
        }),
      };
    } catch {
      this.store = { users: [], identities: [] };
    }
    return this.store;
  }

  private async persist(): Promise<void> {
    this.writing = this.writing.then(async () => {
      const store = await this.load();
      await mkdir(dirname(this.storePath), { recursive: true });
      const tmp = `${this.storePath}.tmp`;
      await writeFile(tmp, JSON.stringify(store, null, 2), "utf-8");
      await rename(tmp, this.storePath);
    });
    await this.writing;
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
    const instanceId = normalizeInstanceId(channelInstanceId);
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
      await this.persist();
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
    await this.persist();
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

  /** 兼容本地和现有调用；默认实例不要求显式初始化。 */
  async resolveOrCreate(
    platform: string,
    platformUserId: string,
    displayName?: string,
    unionId?: string,
    channelInstanceId = "default",
  ): Promise<UserRecord> {
    return (await this.resolveIdentityOrCreate(platform, channelInstanceId, platformUserId, displayName, unionId)).user;
  }

  async initializeAccount(
    platform: string,
    channelInstanceId: string,
    platformUserId: string,
    accountName: string,
  ): Promise<ResolvedIdentity> {
    const normalized = accountName.trim().normalize("NFKC");
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{1,31}$/u.test(normalized)) {
      throw new Error("账号名称须为 2–32 个字母、数字、点、下划线或连字符，并以字母或数字开头。");
    }
    return this.exclusive(async () => {
      const resolved = await this.resolveIdentityOrCreateUnlocked(platform, channelInstanceId, platformUserId);
      const store = await this.load();
      const duplicate = store.identities.find((identity) =>
        identity !== resolved.identity &&
        identity.platform === platform &&
        identity.channelInstanceId === normalizeInstanceId(channelInstanceId) &&
        identity.accountName?.toLowerCase() === normalized.toLowerCase(),
      );
      if (duplicate) throw new Error(`账号名称已被当前应用中的其他用户使用: ${normalized}`);
      resolved.identity.accountName = normalized;
      await this.persist();
      return resolved;
    });
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.load()).users.slice();
  }

  async findUser(userId: string): Promise<UserRecord | undefined> {
    return (await this.load()).users.find((user) => user.userId === userId);
  }

  async setAdmin(userId: string, isAdmin: boolean): Promise<void> {
    const user = (await this.load()).users.find((item) => item.userId === userId);
    if (!user) throw new Error(`用户不存在: ${userId}`);
    user.isAdmin = isAdmin;
    await this.persist();
  }

  async setStatus(userId: string, status: "active" | "disabled"): Promise<void> {
    const user = (await this.load()).users.find((item) => item.userId === userId);
    if (!user) throw new Error(`用户不存在: ${userId}`);
    user.status = status;
    await this.persist();
  }

  async mergeUsers(fromUserId: string, toUserId: string): Promise<void> {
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
    await this.persist();
    if (moved === 0) console.warn(`警告: ${fromUserId} 没有任何身份绑定`);
  }
}
