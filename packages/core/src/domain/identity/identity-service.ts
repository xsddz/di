/**
 * IdentityService：用户身份映射（渠道身份 → 内部 user_id）。
 *
 * 存储（MVP：JSON 文件，结构对应未来的两张表）：
 * - users:      内部用户（家目录、会话、配置跟随 user_id）
 * - identities: 渠道身份绑定（platform + platformUserId 唯一）
 *
 * 详见 docs/overview.md §3.1。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface UserRecord {
  /** 内部短 ID，如 u_a1b2c3，同时是家目录名 */
  userId: string;
  displayName: string;
  isAdmin: boolean;
  status: "active" | "disabled";
  createdAt: number;
}

export interface IdentityRecord {
  platform: string;
  /** 渠道内用户标识（飞书 open_id / CLI "local"） */
  platformUserId: string;
  /** 备用统一标识（飞书 union_id） */
  unionId?: string;
  userId: string;
}

interface StoreShape {
  users: UserRecord[];
  identities: IdentityRecord[];
}

function newUserId(): string {
  return `u_${randomBytes(3).toString("hex")}`;
}

export class IdentityService {
  private store: StoreShape | null = null;
  private writing = Promise.resolve();

  constructor(private readonly storePath: string) {}

  private async load(): Promise<StoreShape> {
    if (this.store) return this.store;
    try {
      const raw = await readFile(this.storePath, "utf-8");
      const parsed = JSON.parse(raw) as StoreShape;
      this.store = {
        users: (parsed.users ?? []).map((user) => ({ ...user, status: user.status ?? "active" })),
        identities: parsed.identities ?? [],
      };
    } catch {
      this.store = { users: [], identities: [] };
    }
    return this.store;
  }

  /** 串行化的原子写（临时文件 + rename），避免并发损坏 */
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

  /**
   * 渠道消息到达时调用：命中绑定返回对应用户，未命中自动开通。
   */
  async resolveOrCreate(
    platform: string,
    platformUserId: string,
    displayName?: string,
    unionId?: string,
  ): Promise<UserRecord> {
    const store = await this.load();
    const binding = store.identities.find(
      (i) => i.platform === platform && i.platformUserId === platformUserId,
    );
    if (binding) {
      const user = store.users.find((u) => u.userId === binding.userId);
      if (user) return user;
      // 数据不一致（用户被删但绑定残留）：修复绑定
      binding.userId = newUserId();
      const fresh: UserRecord = {
        userId: binding.userId,
        displayName: displayName ?? platformUserId,
        isAdmin: false,
        status: "active",
        createdAt: Date.now(),
      };
      store.users.push(fresh);
      await this.persist();
      return fresh;
    }

    const user: UserRecord = {
      userId: newUserId(),
      displayName: displayName ?? platformUserId,
      isAdmin: false,
      status: "active",
      createdAt: Date.now(),
    };
    store.users.push(user);
    store.identities.push({ platform, platformUserId, unionId, userId: user.userId });
    await this.persist();
    return user;
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.load()).users.slice();
  }

  async findUser(userId: string): Promise<UserRecord | undefined> {
    return (await this.load()).users.find((u) => u.userId === userId);
  }

  async setAdmin(userId: string, isAdmin: boolean): Promise<void> {
    const user = (await this.load()).users.find((u) => u.userId === userId);
    if (!user) throw new Error(`用户不存在: ${userId}`);
    user.isAdmin = isAdmin;
    await this.persist();
  }

  async setStatus(userId: string, status: "active" | "disabled"): Promise<void> {
    const user = (await this.load()).users.find((u) => u.userId === userId);
    if (!user) throw new Error(`用户不存在: ${userId}`);
    user.status = status;
    await this.persist();
  }

  /**
   * 合并用户身份（跨渠道同一人）：把 from 的所有绑定转移到 to。
   * 家目录等全部跟随 user_id，无需迁移文件。
   */
  async mergeUsers(fromUserId: string, toUserId: string): Promise<void> {
    const store = await this.load();
    if (fromUserId === toUserId) throw new Error("不能合并到自身");
    if (!store.users.some((u) => u.userId === toUserId)) throw new Error(`目标用户不存在: ${toUserId}`);
    let moved = 0;
    for (const identity of store.identities) {
      if (identity.userId === fromUserId) {
        identity.userId = toUserId;
        moved++;
      }
    }
    store.users = store.users.filter((u) => u.userId !== fromUserId);
    await this.persist();
    if (moved === 0) console.warn(`警告: ${fromUserId} 没有任何身份绑定`);
  }
}
