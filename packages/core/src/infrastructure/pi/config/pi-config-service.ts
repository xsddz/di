/**
 * PiConfigService：pi 全局共享 + 用户覆盖配置管理。
 *
 * - models.json 合并：全局为基础，用户覆盖同名 provider → 写入合并文件
 * - 认证：链式 CredentialStore（用户优先，全局兜底）
 * - ModelRuntime：统一创建，models-store.json 按用户隔离
 * - 全局管理：支持管理员原子维护全局 Provider、模型、默认模型与全局凭据，并通过 ModelRuntime 权威校验
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import {
  ModelRuntime,
  readStoredCredential,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type ModelsStore,
} from "../sdk/pi-sdk.js";
import type {
  GlobalCredentialSummary,
  GlobalCustomProviderInput,
  GlobalModelCatalog,
  GlobalModelDefinitionInput,
  GlobalModelStatus,
  GlobalProviderSummary,
  KnownProviderSummary,
  SetGlobalApiKeyResult,
} from "../../../ports/administration/model-catalog.js";
import type { ProviderProtocol } from "../../../ports/provider/provider-management.js";
import type { UserSpace } from "../../../domain/userspace/user-space.js";
import { PiCredentialStore } from "./pi-credential-store.js";
import { pinnedPublicHttpsGetJson, resolveLiteralDiscoveryKey } from "./pinned-discovery-http.js";

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SUPPORTED_PROTOCOLS = new Set<ProviderProtocol>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);
const PROTOCOL_ALIASES: Record<string, ProviderProtocol> = {
  "openai-chat": "openai-completions",
  "openai-completions": "openai-completions",
  "openai-responses": "openai-responses",
  anthropic: "anthropic-messages",
  "anthropic-messages": "anthropic-messages",
  gemini: "google-generative-ai",
  google: "google-generative-ai",
  "google-generative-ai": "google-generative-ai",
};

export interface StoredModelEntry {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  [key: string]: unknown;
}

export interface StoredProviderEntry {
  name?: string;
  baseUrl?: string;
  api?: ProviderProtocol | string;
  authHeader?: boolean;
  models?: StoredModelEntry[];
  [key: string]: unknown;
}

export interface ModelsConfig {
  providers?: Record<string, StoredProviderEntry>;
  /** 可选：全局默认模型，格式 "provider/modelId"；未设置时取可用列表第一个 */
  defaultModel?: string;
  [key: string]: unknown;
}

/**
 * 隔离 Worker 进程使用的内存态脱敏全局配置快照。
 * 不含任何全局 API Key，由控制面 GlobalProviderProxy 签发并按需刷新。
 */
export interface VirtualGlobalConfig {
  version: string;
  defaultModel?: string;
  providers: Record<string, StoredProviderEntry>;
  /** 无私密固定头的自定义全局供应商真实上游 URL，用于用户自配个人凭据时直连而非走代理 401。 */
  directBaseUrls?: Record<string, string>;
  proxiedProviders: string[];
  proxyToken: string;
}

export interface PiConfigServiceOptions {
  virtualGlobal?: VirtualGlobalConfig;
}

const NOOP_MODELS_STORE: ModelsStore = {
  async read() { return undefined; },
  async write() {},
  async delete() {},
};

async function readJsonStrict<T extends Record<string, unknown>>(path: string, label: string): Promise<{ exists: boolean; data: T }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { exists: false, data: {} as T };
    }
    throw new Error(`无法读取${label} (${path}): ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} JSON 语法错误 (${path}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象 (${path})。`);
  }
  return { exists: true, data: parsed as T };
}

async function writeJsonAtomic(path: string, data: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", mode });
    await chmod(tmp, mode).catch(() => undefined);
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

async function fileVersion(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.ino}:${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    return "error";
  }
}

function hasAnyBaseUrlOverride(entry: StoredProviderEntry | undefined): boolean {
  if (!entry) return false;
  if (typeof entry.baseUrl === "string" && entry.baseUrl.trim().length > 0) return true;
  if (Array.isArray(entry.models)) {
    for (const model of entry.models) {
      const modelBaseUrl = (model as { baseUrl?: unknown } | undefined)?.baseUrl;
      if (typeof modelBaseUrl === "string" && modelBaseUrl.trim().length > 0) return true;
    }
  }
  return false;
}

function readUserBaseUrlOverridesSync(path: string): Set<string> {
  const overridden = new Set<string>();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as ModelsConfig;
    for (const [id, entry] of Object.entries(parsed?.providers ?? {})) {
      if (hasAnyBaseUrlOverride(entry)) {
        overridden.add(id);
      }
    }
  } catch {
    // 缺失或不可读时不阻塞同步读取；后续 resolveModelsPath 会做严格校验
  }
  return overridden;
}

export function parseProviderProtocol(value: string): ProviderProtocol {
  const protocol = PROTOCOL_ALIASES[value.trim().toLowerCase()];
  if (!protocol || !SUPPORTED_PROTOCOLS.has(protocol)) {
    throw new Error(`不支持的协议类型: ${value}。支持: openai-completions, openai-responses, anthropic-messages, google-generative-ai`);
  }
  return protocol;
}

function normalizeProviderId(value: string): string {
  const id = value.trim().toLowerCase();
  if (!PROVIDER_ID_PATTERN.test(id)) {
    throw new Error("Provider ID 只能包含小写字母、数字、点、下划线和连字符，且以字母或数字开头（1–64 字符）。");
  }
  return id;
}

function normalizeBaseUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Base URL 只支持 http:// 或 https://。");
  }
  url.username = "";
  url.password = "";
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  const formatted = url.toString();
  return url.pathname === "/" && !url.search && !url.hash ? formatted.replace(/\/$/, "") : formatted;
}

function normalizeModelEntry(input: GlobalModelDefinitionInput): StoredModelEntry {
  const id = input.id.trim();
  if (!id) throw new Error("模型 ID 不能为空。");
  const entry: StoredModelEntry = { id };
  if (input.name?.trim()) entry.name = input.name.trim();
  if (input.reasoning !== undefined) entry.reasoning = input.reasoning;
  if (input.input && input.input.length > 0) entry.input = [...new Set(input.input)];
  if (input.contextWindow !== undefined) {
    if (!Number.isInteger(input.contextWindow) || input.contextWindow < 1) {
      throw new Error(`模型 ${id} 的 contextWindow 必须是正整数。`);
    }
    entry.contextWindow = input.contextWindow;
  }
  if (input.maxTokens !== undefined) {
    if (!Number.isInteger(input.maxTokens) || input.maxTokens < 1) {
      throw new Error(`模型 ${id} 的 maxTokens 必须是正整数。`);
    }
    entry.maxTokens = input.maxTokens;
  }
  return entry;
}

function isPrivateIpv4(ipv4: string): boolean {
  const parts = ipv4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 100 && b >= 64 && b <= 127);
}

function parseIpv6Hextets(addr: string): number[] | undefined {
  if (isIP(addr) !== 6) return undefined;
  let normalized = addr;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const octets = normalized.slice(lastColon + 1).split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return undefined;
  const nums = full.map((part) => parseInt(part, 16));
  return nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? undefined : nums;
}

function ipv4FromHextets(hi: number, lo: number): string {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function isPrivateAddress(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!cleaned) return true;
  const family = isIP(cleaned);
  if (family === 4) return isPrivateIpv4(cleaned);
  if (family !== 6) return true;
  const h = parseIpv6Hextets(cleaned);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  // 未指定 ::/128、回环 ::1/128、IPv4 兼容 ::/96、IPv4 映射 ::ffff:0:0/96、IPv4 翻译 ::ffff:0:0:0/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0) {
    if (h4 === 0 && h5 === 0) return true;
    if (h4 === 0 && h5 === 0xffff) return isPrivateIpv4(ipv4FromHextets(h6, h7));
    if (h4 === 0xffff && h5 === 0) return true;
  }
  // NAT64 64:ff9b::/96 与本地 NAT64 64:ff9b:1::/48
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 1)) {
    return true;
  }
  // Discard-only 100::/64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // IETF 协议保留 2001::/23（含 Teredo/Benchmarking）、文档地址 2001:db8::/32、已废弃 6to4 2002::/16
  if (h0 === 0x2001 && ((h1 & 0xfe00) === 0 || h1 === 0x0db8)) return true;
  if (h0 === 0x2002) return true;
  // ULA fc00::/7、链路本地 fe80::/10、已废弃站点本地 fec0::/10、多播 ff00::/8
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

export const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;

export async function readJsonResponseWithLimit(
  response: Response,
  maxBytes = MAX_DISCOVERY_RESPONSE_BYTES,
): Promise<unknown> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`模型发现响应体过大（超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB）`);
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`模型发现响应体过大（超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB）`);
    }
    return JSON.parse(text);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`模型发现响应体过大（超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB）`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
}

function discoveryUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const parsed = new URL(baseUrl);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (protocol === "anthropic-messages") {
    parsed.pathname = `${path.endsWith("/v1") ? path : `${path}/v1`}/models`;
  } else {
    parsed.pathname = `${path}/models`;
  }
  return parsed.toString();
}

function discoveryHeaders(credential: Credential | undefined, protocol: ProviderProtocol): Record<string, string> {
  if (!credential || credential.type !== "api_key") return {};
  const key = resolveLiteralDiscoveryKey(credential.key);
  if (!key) return {};
  if (protocol === "google-generative-ai") return { "x-goog-api-key": key };
  if (protocol === "anthropic-messages") {
    return { "x-api-key": key, "anthropic-version": "2023-06-01" };
  }
  return { Authorization: `Bearer ${key}` };
}

/** 合并全局/代理供应商与用户自定义配置：若用户条目未显式覆写 baseUrl，则保留全局/代理 baseUrl，防止凭据泄漏到公网上游。 */
function mergeProvidersPreservingBaseUrl(
  baseProviders: Record<string, StoredProviderEntry>,
  userProviders: Record<string, StoredProviderEntry>,
): Record<string, StoredProviderEntry> {
  const merged: Record<string, StoredProviderEntry> = { ...baseProviders };
  for (const [id, userEntry] of Object.entries(userProviders)) {
    const baseEntry = baseProviders[id];
    if (baseEntry?.baseUrl && (!userEntry.baseUrl || !userEntry.baseUrl.trim())) {
      merged[id] = { ...userEntry, baseUrl: baseEntry.baseUrl };
    } else {
      merged[id] = userEntry;
    }
  }
  return merged;
}

function extractDiscoveredModels(payload: unknown): Array<{ id: string; name?: string }> {
  const object = payload as { data?: unknown; models?: unknown } | undefined;
  const list = Array.isArray(object?.data)
    ? object.data
    : Array.isArray(object?.models)
      ? object.models
      : [];
  const models = new Map<string, { id: string; name?: string }>();
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) models.set(id, { id });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const entry = item as { id?: unknown; name?: unknown; displayName?: unknown; display_name?: unknown };
    const id = (typeof entry.id === "string"
      ? entry.id
      : typeof entry.name === "string"
        ? entry.name.replace(/^models\//, "")
        : "").trim();
    if (!id) continue;
    const name = typeof entry.displayName === "string"
      ? entry.displayName.trim()
      : typeof entry.display_name === "string"
        ? entry.display_name.trim()
        : undefined;
    models.set(id, { id, ...(name && name !== id ? { name } : {}) });
    if (models.size >= 200) break;
  }
  return [...models.values()];
}

export class PiConfigService implements GlobalModelCatalog {
  private globalMutationChain: Promise<unknown> = Promise.resolve();
  private virtualGlobal?: VirtualGlobalConfig;

  constructor(private readonly userSpace: UserSpace, options: PiConfigServiceOptions = {}) {
    this.virtualGlobal = options.virtualGlobal;
  }

  /** 在隔离 Worker 内热更新脱敏全局模型快照。 */
  setVirtualGlobal(snapshot: VirtualGlobalConfig | undefined): void {
    this.virtualGlobal = snapshot;
  }

  /** 读取全局 models.json 原始结构（供控制面代理构建脱敏快照使用）。 */
  async readGlobalModelsConfig(): Promise<ModelsConfig> {
    const { data } = await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json");
    return data;
  }

  private serializedGlobal<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.globalMutationChain.then(operation, operation);
    this.globalMutationChain = result.catch(() => undefined);
    return result;
  }

  /** 返回全局 models.json 与 auth.json 的轻量版本指纹，用于运行中缓存检测配置变化。 */
  async getGlobalConfigVersion(): Promise<string> {
    if (this.virtualGlobal) return this.virtualGlobal.version;
    const [models, auth] = await Promise.all([
      fileVersion(this.userSpace.globalModelsPath()),
      fileVersion(this.userSpace.globalAuthPath()),
    ]);
    return `${models}|${auth}`;
  }

  /** 判断 providerId 是否为全局自定义供应商（区别于 pi 内置供应商）。 */
  async isGlobalCustomProvider(providerId: string): Promise<boolean> {
    const id = providerId.trim().toLowerCase();
    const providers = this.virtualGlobal
      ? this.virtualGlobal.providers
      : (await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json")).data.providers;
    const entry = providers?.[id];
    return Boolean(entry && (entry.api || (entry.models && entry.models.length > 0)));
  }

  /** 用户优先、全局兜底的 pi CredentialStore；用户覆写 baseUrl 时阻断全局兜底防凭据外泄。 */
  createCredentialStore(userId: string, overriddenBaseUrlProviders?: ReadonlySet<string>): PiCredentialStore {
    const skipGlobal = (providerId: string): boolean => {
      if (overriddenBaseUrlProviders) return overriddenBaseUrlProviders.has(providerId);
      return readUserBaseUrlOverridesSync(this.userSpace.userModelsPath(userId)).has(providerId);
    };
    if (this.virtualGlobal) {
      return new PiCredentialStore(
        this.userSpace.userAuthPath(userId),
        undefined,
        (providerId) => {
          const snapshot = this.virtualGlobal;
          if (!snapshot || !snapshot.proxiedProviders.includes(providerId)) return undefined;
          return { type: "api_key", key: snapshot.proxyToken };
        },
        skipGlobal,
      );
    }
    const globalStore = this.createGlobalCredentialStore(true);
    return new PiCredentialStore(
      this.userSpace.userAuthPath(userId),
      this.userSpace.globalAuthPath(),
      undefined,
      skipGlobal,
      (providerId, fn) => globalStore.modify(providerId, fn),
    );
  }

  /** 全局 CredentialStore：默认只读；代理层可启用受限的 OAuth 续期写回。 */
  private createGlobalCredentialStore(allowOAuthRefresh = false): CredentialStore {
    const globalAuthPath = this.userSpace.globalAuthPath();
    return {
      async read(providerId: string): Promise<Credential | undefined> {
        return readStoredCredential(providerId, globalAuthPath);
      },
      async list(): Promise<readonly CredentialInfo[]> {
        const { data } = await readJsonStrict<Record<string, Credential>>(globalAuthPath, "全局 auth.json");
        return Object.entries(data).map(([providerId, cred]) => ({ providerId, type: cred.type }));
      },
      modify: async (providerId, fn): Promise<Credential | undefined> => {
        if (!allowOAuthRefresh) {
          throw new Error("只读全局凭据存储不支持直接修改。");
        }
        return this.serializedGlobal(async () => {
          const { data } = await readJsonStrict<Record<string, Credential>>(globalAuthPath, "全局 auth.json");
          const current = data[providerId];
          if (!current || current.type !== "oauth") {
            throw new Error("代理全局凭据存储仅允许刷新已有的全局 OAuth 凭据。");
          }
          const next = await fn(current);
          if (next === undefined) return current;
          if (next.type !== "oauth") {
            throw new Error("代理全局凭据存储拒绝将 OAuth 凭据替换为其他类型。");
          }
          data[providerId] = next;
          await writeJsonAtomic(globalAuthPath, data, 0o600);
          return next;
        });
      },
      async delete(): Promise<void> {
        throw new Error("全局凭据存储不支持通过 ModelRuntime 直接删除。");
      },
    };
  }

  /** 创建仅包含内置供应商 + 全局配置的 ModelRuntime（离线预热本地认证快照，不发网络请求）。 */
  async createGlobalModelRuntime(options: { allowOAuthRefresh?: boolean; modelsPathOverride?: string | null } = {}): Promise<ModelRuntime> {
    let modelsPath: string | null;
    if (options.modelsPathOverride !== undefined) {
      modelsPath = options.modelsPathOverride;
    } else {
      const globalPath = this.userSpace.globalModelsPath();
      const { exists } = await readJsonStrict<ModelsConfig>(globalPath, "全局 models.json");
      modelsPath = exists ? globalPath : null;
    }
    return ModelRuntime.create({
      credentials: this.createGlobalCredentialStore(options.allowOAuthRefresh === true),
      modelsPath,
      modelsStore: NOOP_MODELS_STORE,
      allowModelNetwork: false,
      refreshOnCreate: true,
    });
  }

  private async resolveModelsConfig(
    userId: string,
    overrideUserConfig?: ModelsConfig,
    validateOnly = false,
  ): Promise<{
    modelsPath: string | null;
    overriddenBaseUrlProviders: Set<string>;
    tempPath?: string;
  }> {
    const userPath = this.userSpace.userModelsPath(userId);
    const userConfig = overrideUserConfig ?? (await readJsonStrict<ModelsConfig>(userPath, "用户 models.json")).data;
    const overriddenBaseUrlProviders = new Set<string>();
    for (const [id, entry] of Object.entries(userConfig.providers ?? {})) {
      if (hasAnyBaseUrlOverride(entry)) {
        overriddenBaseUrlProviders.add(id);
      }
    }

    if (this.virtualGlobal) {
      const userAuthPath = this.userSpace.userAuthPath(userId);
      const filteredGlobalProviders: Record<string, StoredProviderEntry> = {};
      for (const [id, entry] of Object.entries(this.virtualGlobal.providers)) {
        const hasPersonalCred = Boolean(readStoredCredential(id, userAuthPath));
        const isBuiltInProxyOverride = !entry.api && !(entry.models && entry.models.length > 0);
        if (hasPersonalCred) {
          if (isBuiltInProxyOverride) {
            // 用户为内置供应商配置了个人凭据：跳过代理重定向，直连官方上游
            continue;
          }
          const directBaseUrl = this.virtualGlobal.directBaseUrls?.[id];
          if (directBaseUrl) {
            // 用户为全局自定义供应商配置了个人凭据：改用其真实上游 URL 直连，避免代理 401
            filteredGlobalProviders[id] = { ...entry, baseUrl: directBaseUrl };
            continue;
          }
        }
        filteredGlobalProviders[id] = entry;
      }
      const mergedProviders = mergeProvidersPreservingBaseUrl(
        filteredGlobalProviders,
        userConfig.providers ?? {},
      );
      if (Object.keys(mergedProviders).length === 0) {
        return { modelsPath: null, overriddenBaseUrlProviders };
      }
      const merged: ModelsConfig = {
        ...(this.virtualGlobal.defaultModel ? { defaultModel: this.virtualGlobal.defaultModel } : {}),
        providers: mergedProviders,
      };
      const targetPath = validateOnly
        ? `${this.userSpace.mergedModelsPath(userId)}.validate.${randomUUID()}.tmp`
        : this.userSpace.mergedModelsPath(userId);
      await writeJsonAtomic(targetPath, merged, 0o600);
      return { modelsPath: targetPath, overriddenBaseUrlProviders, ...(validateOnly ? { tempPath: targetPath } : {}) };
    }

    const globalPath = this.userSpace.globalModelsPath();
    const globalFile = await readJsonStrict<ModelsConfig>(globalPath, "全局 models.json");
    const globalConfig = globalFile.data;
    const hasUserProviders = Boolean(userConfig.providers && Object.keys(userConfig.providers).length > 0);
    const hasGlobalProviders = Boolean(globalConfig.providers && Object.keys(globalConfig.providers).length > 0);

    const mergedOutsideHome = resolve(this.userSpace.globalDir(), ".merged", `${userId}.models.json`);
    if (!hasUserProviders) {
      if (!validateOnly) {
        await unlink(mergedOutsideHome).catch(() => undefined);
        await unlink(this.userSpace.mergedModelsPath(userId)).catch(() => undefined);
      }
      return { modelsPath: hasGlobalProviders ? globalPath : null, overriddenBaseUrlProviders };
    }

    const merged: ModelsConfig = {
      ...globalConfig,
      providers: mergeProvidersPreservingBaseUrl(
        globalConfig.providers ?? {},
        userConfig.providers ?? {},
      ),
    };

    // none 模式下把合并结果存放在控制面全局目录（用户家目录之外），避免用户 read 工具读取全局内联 apiKey/headers
    const targetPath = validateOnly
      ? `${mergedOutsideHome}.validate.${randomUUID()}.tmp`
      : mergedOutsideHome;
    await writeJsonAtomic(targetPath, merged, 0o600);
    if (!validateOnly) {
      await unlink(this.userSpace.mergedModelsPath(userId)).catch(() => undefined);
    }
    return { modelsPath: targetPath, overriddenBaseUrlProviders, ...(validateOnly ? { tempPath: targetPath } : {}) };
  }

  /** 在写入线上用户 models.json 之前，通过临时合并文件做权威校验（不触碰线上文件与合并缓存）。 */
  async validateUserModelsCandidate(userId: string, candidateConfig: ModelsConfig): Promise<ModelRuntime> {
    const { modelsPath, overriddenBaseUrlProviders, tempPath } = await this.resolveModelsConfig(userId, candidateConfig, true);
    try {
      const runtime = await ModelRuntime.create({
        credentials: this.createCredentialStore(userId, overriddenBaseUrlProviders),
        modelsPath,
        modelsStore: NOOP_MODELS_STORE,
        allowModelNetwork: false,
        refreshOnCreate: true,
      });
      if (runtime.getError()) throw new Error(runtime.getError());
      return runtime;
    } finally {
      if (tempPath) {
        await unlink(tempPath).catch(() => undefined);
      }
    }
  }

  /**
   * 合并全局 + 用户 models.json，返回应传给 ModelRuntime 的 modelsPath。
   * - 两者都无 → null（仅内置模型）
   * - 仅全局 → 全局路径（无需合并文件）
   * - 有用户配置 → 写入用户目录下 models.merged.json 后返回
   */
  async resolveModelsPath(userId: string): Promise<string | null> {
    return (await this.resolveModelsConfig(userId)).modelsPath;
  }

  /** 为用户创建 ModelRuntime（认证 + 模型配置 + 目录缓存均按用户隔离，离线预热本地认证快照） */
  async createModelRuntime(userId: string): Promise<ModelRuntime> {
    const { modelsPath, overriddenBaseUrlProviders } = await this.resolveModelsConfig(userId);
    return ModelRuntime.create({
      credentials: this.createCredentialStore(userId, overriddenBaseUrlProviders),
      modelsPath,
      modelsStorePath: `${this.userSpace.agentDir(userId)}/models-store.json`,
      allowModelNetwork: false,
      refreshOnCreate: true,
    });
  }

  /** 全局配置指定的默认模型（"provider/modelId"），未配置返回 null */
  async getGlobalDefaultModel(): Promise<{ provider: string; id: string } | null> {
    const rawDefault = this.virtualGlobal
      ? this.virtualGlobal.defaultModel
      : (await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json")).data.defaultModel;
    if (!rawDefault) return null;
    const slash = rawDefault.indexOf("/");
    if (slash <= 0 || slash === rawDefault.length - 1) {
      console.warn(`[config] defaultModel 格式错误（应为 provider/modelId）: ${rawDefault}`);
      return null;
    }
    return { provider: rawDefault.slice(0, slash), id: rawDefault.slice(slash + 1) };
  }

  /** 管理员/展示用：列出全局模型池（provider 与模型名） */
  async listGlobalModels(): Promise<Array<{ provider: string; models: string[] }>> {
    const { data: config } = await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json");
    return Object.entries(config.providers ?? {}).map(([name, value]) => {
      const models = (value.models ?? []).map((m) => m.id).filter(Boolean);
      return { provider: name, models };
    });
  }

  /** 原子更新全局 models.json：先写临时文件经 pi ModelRuntime 权威校验，通过后再原子替换线上文件。 */
  private async updateGlobalModelsAtomic<T>(
    mutator: (current: ModelsConfig) => Promise<{ next: ModelsConfig; result: T }> | { next: ModelsConfig; result: T },
  ): Promise<T> {
    return this.serializedGlobal(async () => {
      const path = this.userSpace.globalModelsPath();
      const { data: original } = await readJsonStrict<ModelsConfig>(path, "全局 models.json");
      const working: ModelsConfig = structuredClone(original);
      const { next, result } = await mutator(working);
      const normalized: ModelsConfig = {
        ...next,
        providers: next.providers ?? {},
      };
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const stagePath = `${path}.${randomUUID()}.stage.json`;
      try {
        await writeFile(stagePath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
        await chmod(stagePath, 0o600).catch(() => undefined);
        const runtime = await this.createGlobalModelRuntime({ modelsPathOverride: stagePath });
        if (runtime.getError()) throw new Error(runtime.getError());
        await rename(stagePath, path);
      } catch (error) {
        await unlink(stagePath).catch(() => undefined);
        throw error;
      }
      return result;
    });
  }

  async getGlobalModelStatus(): Promise<GlobalModelStatus> {
    let configError: string | undefined;
    let modelsConfig: ModelsConfig = {};
    let storedCredentials: GlobalCredentialSummary[] = [];

    try {
      modelsConfig = (await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json")).data;
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }

    try {
      const { data } = await readJsonStrict<Record<string, Credential>>(this.userSpace.globalAuthPath(), "全局 auth.json");
      storedCredentials = Object.entries(data)
        .map(([providerId, cred]) => ({ providerId, type: cred?.type ?? "unknown" }))
        .sort((a, b) => a.providerId.localeCompare(b.providerId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      configError = configError ? `${configError}；${message}` : message;
    }

    if (configError) {
      return {
        defaultModel: typeof modelsConfig.defaultModel === "string" ? modelsConfig.defaultModel : undefined,
        defaultModelValid: false,
        defaultModelAuthenticated: false,
        customProviders: [],
        storedCredentials,
        availableProviders: [],
        availableModelsCount: 0,
        configError,
      };
    }

    const runtime = await this.createGlobalModelRuntime();
    if (runtime.getError()) {
      return {
        defaultModel: typeof modelsConfig.defaultModel === "string" ? modelsConfig.defaultModel : undefined,
        defaultModelValid: false,
        defaultModelAuthenticated: false,
        customProviders: [],
        storedCredentials,
        availableProviders: [],
        availableModelsCount: 0,
        configError: runtime.getError(),
      };
    }

    const available = await runtime.getAvailable();
    const availableByProvider = new Map<string, { id: string; name: string; modelCount: number }>();
    for (const model of available) {
      const existing = availableByProvider.get(model.provider);
      if (existing) {
        existing.modelCount += 1;
      } else {
        availableByProvider.set(model.provider, {
          id: model.provider,
          name: runtime.getProvider(model.provider)?.name ?? model.provider,
          modelCount: 1,
        });
      }
    }

    const customProviders: GlobalProviderSummary[] = Object.entries(modelsConfig.providers ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, entry]) => ({
        id,
        name: entry.name,
        baseUrl: entry.baseUrl,
        protocol: entry.api as ProviderProtocol | undefined,
        models: (entry.models ?? []).map((model) => model.id).filter(Boolean),
        builtInOverride: !entry.api && !(entry.models && entry.models.length > 0),
        authConfigured: runtime.hasConfiguredAuth(id) || runtime.getProviderAuthStatus(id).configured,
      }));

    const defaultModel = typeof modelsConfig.defaultModel === "string" ? modelsConfig.defaultModel.trim() || undefined : undefined;
    let defaultModelValid = false;
    let defaultModelAuthenticated = false;
    if (defaultModel) {
      const slash = defaultModel.indexOf("/");
      if (slash > 0 && slash < defaultModel.length - 1) {
        const provider = defaultModel.slice(0, slash);
        const modelId = defaultModel.slice(slash + 1);
        const found = runtime.getModel(provider, modelId);
        defaultModelValid = Boolean(found);
        if (found) {
          defaultModelAuthenticated =
            runtime.hasConfiguredAuth(provider) || (await runtime.checkAuth(provider)) !== undefined;
        }
      }
    }

    return {
      defaultModel,
      defaultModelValid,
      defaultModelAuthenticated,
      customProviders,
      storedCredentials,
      availableProviders: [...availableByProvider.values()].sort((a, b) => a.id.localeCompare(b.id)),
      availableModelsCount: available.length,
    };
  }

  async listKnownProviders(): Promise<KnownProviderSummary[]> {
    const { data: config } = await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json");
    const runtime = await this.createGlobalModelRuntime();
    if (runtime.getError()) throw new Error(runtime.getError());
    const configured = config.providers ?? {};
    return runtime.getProviders()
      .map((provider) => {
        const entry = configured[provider.id];
        const builtInOverride = Boolean(entry && !entry.api && !(entry.models && entry.models.length > 0));
        const custom = Boolean(entry && !builtInOverride);
        return {
          id: provider.id,
          name: provider.name,
          custom,
          builtInOverride,
          authConfigured: runtime.hasConfiguredAuth(provider.id) || runtime.getProviderAuthStatus(provider.id).configured,
          modelCount: provider.getModels().length,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async setGlobalDefaultModel(modelRef: string | null): Promise<{ defaultModel?: string; authenticated: boolean }> {
    if (modelRef === null) {
      await this.updateGlobalModelsAtomic((current) => {
        delete current.defaultModel;
        return { next: current, result: undefined };
      });
      return { defaultModel: undefined, authenticated: false };
    }

    const trimmed = modelRef.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new Error("默认模型格式必须为 <provider>/<modelId>，例如 openai/gpt-4o 或 my-proxy/gpt-5.4。");
    }
    const provider = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    return this.updateGlobalModelsAtomic(async (current) => {
      const runtime = await this.createGlobalModelRuntime();
      if (runtime.getError()) throw new Error(runtime.getError());
      const model = runtime.getModel(provider, modelId);
      if (!model) {
        throw new Error(`模型不存在: ${trimmed}。请先确认内置供应商或通过 di admin provider add 添加自定义供应商。`);
      }
      const authenticated =
        runtime.hasConfiguredAuth(model.provider) || (await runtime.checkAuth(model.provider)) !== undefined;
      const canonical = `${model.provider}/${model.id}`;
      current.defaultModel = canonical;
      return { next: current, result: { defaultModel: canonical, authenticated } };
    });
  }

  async setGlobalCustomProvider(input: GlobalCustomProviderInput): Promise<GlobalProviderSummary> {
    const id = normalizeProviderId(input.id);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const protocol = parseProviderProtocol(input.protocol);
    if (!input.models || input.models.length === 0) {
      throw new Error("自定义供应商至少需要配置一个模型 ID（或使用 --discover 自动发现）。");
    }
    const seen = new Set<string>();
    const models: StoredModelEntry[] = [];
    for (const model of input.models) {
      const normalized = normalizeModelEntry(model);
      if (seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      models.push(normalized);
    }

    await this.updateGlobalModelsAtomic(async (current) => {
      const existingRuntime = await this.createGlobalModelRuntime();
      const existingEntry = current.providers?.[id];
      const isExistingCustom = Boolean(existingEntry && (existingEntry.api || (existingEntry.models && existingEntry.models.length > 0)));
      if (existingRuntime.getProvider(id) && !isExistingCustom) {
        throw new Error(`“${id}” 是 pi 内置供应商；如需修改其 Base URL，请使用 provider override，或改用自定义名称（如 ${id}-proxy）。`);
      }
      const providers = { ...(current.providers ?? {}) };
      providers[id] = {
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        baseUrl,
        api: protocol,
        ...(input.authHeader !== undefined ? { authHeader: input.authHeader } : {}),
        models,
      };
      return { next: { ...current, providers }, result: undefined };
    });

    const runtime = await this.createGlobalModelRuntime();
    return {
      id,
      name: input.name?.trim() || undefined,
      baseUrl,
      protocol,
      models: models.map((model) => model.id),
      builtInOverride: false,
      authConfigured: runtime.hasConfiguredAuth(id) || runtime.getProviderAuthStatus(id).configured,
    };
  }

  async setGlobalBuiltInOverride(providerId: string, baseUrlValue: string): Promise<GlobalProviderSummary> {
    const id = normalizeProviderId(providerId);
    const baseUrl = normalizeBaseUrl(baseUrlValue);

    const builtInName = await this.updateGlobalModelsAtomic(async (current) => {
      const existingRuntime = await this.createGlobalModelRuntime();
      const existingEntry = current.providers?.[id];
      const isExistingCustom = Boolean(existingEntry && (existingEntry.api || (existingEntry.models && existingEntry.models.length > 0)));
      if (isExistingCustom) {
        throw new Error(`“${id}” 是自定义供应商，请使用 provider add 更新其配置。`);
      }
      const builtIn = existingRuntime.getProvider(id);
      if (!builtIn) {
        throw new Error(`未找到内置供应商: ${id}。自定义供应商请使用 provider add。`);
      }
      const providers = { ...(current.providers ?? {}) };
      providers[id] = { baseUrl };
      return { next: { ...current, providers }, result: builtIn.name };
    });

    const runtime = await this.createGlobalModelRuntime();
    return {
      id,
      name: builtInName,
      baseUrl,
      models: [],
      builtInOverride: true,
      authConfigured: runtime.hasConfiguredAuth(id) || runtime.getProviderAuthStatus(id).configured,
    };
  }

  async removeGlobalProvider(providerId: string): Promise<{ removed: boolean; referencedByDefault: boolean }> {
    const id = normalizeProviderId(providerId);
    return this.updateGlobalModelsAtomic<{ removed: boolean; referencedByDefault: boolean }>((current) => {
      const providers = { ...(current.providers ?? {}) };
      if (!(id in providers)) return { next: current, result: { removed: false, referencedByDefault: false } };
      delete providers[id];
      const referencedByDefault = typeof current.defaultModel === "string" && current.defaultModel.startsWith(`${id}/`);
      return {
        next: { ...current, providers },
        result: { removed: true, referencedByDefault },
      };
    });
  }

  async addGlobalProviderModel(providerId: string, model: GlobalModelDefinitionInput): Promise<GlobalProviderSummary> {
    const id = normalizeProviderId(providerId);
    const normalized = normalizeModelEntry(model);
    let updatedEntry!: StoredProviderEntry;
    await this.updateGlobalModelsAtomic((current) => {
      const providers = { ...(current.providers ?? {}) };
      const provider = providers[id];
      if (!provider) throw new Error(`全局自定义供应商不存在: ${id}`);
      if (!provider.api && !(provider.models && provider.models.length > 0)) {
        throw new Error(`“${id}” 是内置供应商覆盖，不单独维护自定义模型列表。`);
      }
      const models = [...(provider.models ?? [])];
      const index = models.findIndex((item) => item.id === normalized.id);
      if (index >= 0) models[index] = { ...models[index], ...normalized };
      else models.push(normalized);
      updatedEntry = { ...provider, models };
      providers[id] = updatedEntry;
      return { next: { ...current, providers }, result: undefined };
    });

    const runtime = await this.createGlobalModelRuntime();
    return {
      id,
      name: updatedEntry.name,
      baseUrl: updatedEntry.baseUrl,
      protocol: updatedEntry.api as ProviderProtocol | undefined,
      models: (updatedEntry.models ?? []).map((item) => item.id),
      builtInOverride: false,
      authConfigured: runtime.hasConfiguredAuth(id) || runtime.getProviderAuthStatus(id).configured,
    };
  }

  async removeGlobalProviderModel(providerId: string, modelId: string): Promise<GlobalProviderSummary> {
    const id = normalizeProviderId(providerId);
    const targetModelId = modelId.trim();
    if (!targetModelId) throw new Error("模型 ID 不能为空。");
    let updatedEntry!: StoredProviderEntry;
    await this.updateGlobalModelsAtomic((current) => {
      const providers = { ...(current.providers ?? {}) };
      const provider = providers[id];
      if (!provider) throw new Error(`全局自定义供应商不存在: ${id}`);
      const models = (provider.models ?? []).filter((item) => item.id !== targetModelId);
      if (models.length === (provider.models ?? []).length) {
        throw new Error(`供应商 ${id} 中不存在模型: ${targetModelId}`);
      }
      if (models.length === 0) {
        throw new Error(`供应商 ${id} 至少需要保留一个模型；如需移除整个供应商，请使用 provider remove ${id}。`);
      }
      updatedEntry = { ...provider, models };
      providers[id] = updatedEntry;
      return { next: { ...current, providers }, result: undefined };
    });

    const runtime = await this.createGlobalModelRuntime();
    return {
      id,
      name: updatedEntry.name,
      baseUrl: updatedEntry.baseUrl,
      protocol: updatedEntry.api as ProviderProtocol | undefined,
      models: (updatedEntry.models ?? []).map((item) => item.id),
      builtInOverride: false,
      authConfigured: runtime.hasConfiguredAuth(id) || runtime.getProviderAuthStatus(id).configured,
    };
  }

  async discoverModels(input: {
    baseUrl: string;
    protocol: ProviderProtocol;
    providerId?: string;
    allowPrivate?: boolean;
  }): Promise<Array<{ id: string; name?: string }>> {
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const protocol = parseProviderProtocol(input.protocol);
    const url = discoveryUrl(baseUrl, protocol);
    const credential = input.providerId
      ? readStoredCredential(normalizeProviderId(input.providerId), this.userSpace.globalAuthPath())
      : undefined;
    const headers = { Accept: "application/json", ...discoveryHeaders(credential, protocol) };
    if (!input.allowPrivate) {
      const payload = await pinnedPublicHttpsGetJson(url, headers, {
        timeoutMs: 10_000,
        nonHttpsMessage: "自动发现默认仅允许公网 HTTPS 地址；内网或本机服务请显式传入 --allow-private。",
        privateIpMessage: "自动发现默认拒绝访问本机或内网地址；如确需探测内网服务请显式传入 --allow-private。",
      });
      return extractDiscoveredModels(payload);
    }
    const response = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`模型发现请求失败: HTTP ${response.status}`);
    return extractDiscoveredModels(await readJsonResponseWithLimit(response));
  }

  async listGlobalCredentials(): Promise<GlobalCredentialSummary[]> {
    const { data } = await readJsonStrict<Record<string, Credential>>(this.userSpace.globalAuthPath(), "全局 auth.json");
    return Object.entries(data)
      .map(([providerId, cred]) => ({ providerId, type: cred?.type ?? "unknown" }))
      .sort((a, b) => a.providerId.localeCompare(b.providerId));
  }

  async setGlobalApiKey(providerIdValue: string, apiKeyValue: string): Promise<SetGlobalApiKeyResult> {
    const providerId = normalizeProviderId(providerIdValue);
    const apiKey = apiKeyValue.trim();
    if (!apiKey) throw new Error("API Key 不能为空。");

    await this.serializedGlobal(async () => {
      const path = this.userSpace.globalAuthPath();
      const { data } = await readJsonStrict<Record<string, Credential>>(path, "全局 auth.json");
      data[providerId] = { type: "api_key", key: apiKey };
      await writeJsonAtomic(path, data, 0o600);
    });

    const runtime = await this.createGlobalModelRuntime();
    const recognized = Boolean(runtime.getProvider(providerId));
    const available = recognized ? await runtime.getAvailable(providerId) : [];
    return {
      providerId,
      recognized,
      availableModelsCount: available.length,
    };
  }

  async removeGlobalCredential(providerIdValue: string): Promise<boolean> {
    const providerId = normalizeProviderId(providerIdValue);
    return this.serializedGlobal(async () => {
      const path = this.userSpace.globalAuthPath();
      const { exists, data } = await readJsonStrict<Record<string, Credential>>(path, "全局 auth.json");
      if (!exists || !(providerId in data)) return false;
      delete data[providerId];
      await writeJsonAtomic(path, data, 0o600);
      return true;
    });
  }
}
