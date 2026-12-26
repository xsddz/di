/**
 * 链式凭证存储：用户 API Key 优先，全局 API Key 兜底（详见 docs/architecture.md）。
 *
 * 读取路径：用户 auth.json → 全局 auth.json
 * 写入路径：只写用户 auth.json（modify 是唯一写入口，串行化）
 */
import {
  readStoredCredential,
  type AuthOperationOptions,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
} from "../sdk/pi-sdk.js";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

async function readAuthFile(path: string): Promise<Record<string, Credential>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, Credential>;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw new Error(`凭据文件解析失败 (${path}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeAuthFileAtomic(path: string, data: Record<string, Credential>): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

export class PiCredentialStore implements CredentialStore {
  private static readonly writeChains = new Map<string, Promise<unknown>>();
  private readonly lockKey: string;

  constructor(
    private readonly userAuthPath: string,
    private readonly globalAuthPath?: string,
    private readonly ephemeralFallback?: (providerId: string) => Credential | undefined,
    private readonly shouldSkipGlobalFallback?: (providerId: string) => boolean,
    private readonly refreshGlobalOAuth?: (
      providerId: string,
      fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    ) => Promise<Credential | undefined>,
  ) {
    this.lockKey = resolve(userAuthPath);
  }

  /** 按目标 auth.json 路径跨实例串行化写操作，避免同用户多 Scope 并发读-改-写竞争 */
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const previous = PiCredentialStore.writeChains.get(this.lockKey) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    const tail = result.catch(() => undefined);
    PiCredentialStore.writeChains.set(this.lockKey, tail);
    void tail.finally(() => {
      if (PiCredentialStore.writeChains.get(this.lockKey) === tail) {
        PiCredentialStore.writeChains.delete(this.lockKey);
      }
    });
    return result;
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    const userCred = readStoredCredential(providerId, this.userAuthPath);
    if (userCred) return userCred;
    if (this.shouldSkipGlobalFallback?.(providerId)) return undefined;
    return (
      (this.globalAuthPath ? readStoredCredential(providerId, this.globalAuthPath) : undefined) ??
      this.ephemeralFallback?.(providerId)
    );
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    // /provider logout 只能管理该用户通过供应商认证保存的凭据；全局共享凭据不是用户资产。
    const user = await readAuthFile(this.userAuthPath);
    return Object.entries(user).map(([providerId, cred]) => ({
      providerId,
      type: cred.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.serialized(async () => {
      const user = await readAuthFile(this.userAuthPath);
      // 绝不把全局共享凭据或临时代理 Token 复制/提升到用户 auth.json
      const current = user[providerId];
      const next = await fn(current);
      if (next !== undefined) {
        user[providerId] = next;
        await writeAuthFileAtomic(this.userAuthPath, user);
        return next;
      }
      // none 模式下若用户未配置个人凭据但回退使用了全局 OAuth，委托到受控全局 OAuth 刷新路径
      if (
        current === undefined &&
        this.refreshGlobalOAuth &&
        this.globalAuthPath &&
        !this.shouldSkipGlobalFallback?.(providerId)
      ) {
        const globalCred = readStoredCredential(providerId, this.globalAuthPath);
        if (globalCred?.type === "oauth") {
          return this.refreshGlobalOAuth(providerId, fn);
        }
      }
      return current; // undefined 表示保持不变
    });
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    await this.serialized(async () => {
      const user = await readAuthFile(this.userAuthPath);
      if (providerId in user) {
        delete user[providerId];
        await writeAuthFileAtomic(this.userAuthPath, user);
      }
    });
  }
}
