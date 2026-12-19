/**
 * 链式凭证存储：用户 API Key 优先，全局 API Key 兜底（docs/design/02-config.md §7.3）。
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
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, path);
}

export class PiCredentialStore implements CredentialStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly userAuthPath: string,
    private readonly globalAuthPath?: string,
    private readonly ephemeralFallback?: (providerId: string) => Credential | undefined,
  ) {}

  /** 串行化所有写操作，避免并发读-改-写竞争 */
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn);
    this.chain = result.catch(() => undefined);
    return result;
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    return (
      readStoredCredential(providerId, this.userAuthPath) ??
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
      const current =
        user[providerId] ??
        // 兜底凭证可被升级为用户凭证；但临时代理 Token 绝不写入用户 auth.json
        (this.globalAuthPath ? readStoredCredential(providerId, this.globalAuthPath) : undefined);
      const next = await fn(current);
      if (next === undefined) return current; // undefined 表示保持不变
      user[providerId] = next;
      await writeAuthFileAtomic(this.userAuthPath, user);
      return next;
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
