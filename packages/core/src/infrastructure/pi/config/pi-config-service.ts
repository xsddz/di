/**
 * PiConfigService：pi 全局共享 + 用户覆盖配置管理。
 *
 * - models.json 合并：全局为基础，用户覆盖同名 provider → 写入合并文件
 * - 认证：链式 CredentialStore（用户优先，全局兜底）
 * - ModelRuntime：统一创建，models-store.json 按用户隔离
 * - 全局管理：支持管理员原子维护全局 Provider、模型、默认模型与全局凭据，并通过 ModelRuntime 权威校验
 */
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";
import {
  ModelRuntime,
  readStoredCredential,
  type Api,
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
  api?: Api;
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
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", mode });
  await chmod(tmp, mode).catch(() => undefined);
  await rename(tmp, path);
}

async function fileVersion(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    return "error";
  }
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
  return url.toString().replace(/\/$/, "");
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

function isPrivateAddress(address: string): boolean {
  if (address === "::1" || address === "::" || address.startsWith("fe80:") || address.startsWith("fc") || address.startsWith("fd")) return true;
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  const ipv4 = mapped ?? (isIP(address) === 4 ? address : undefined);
  if (!ipv4) return false;
  const [a, b] = ipv4.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
}

function discoveryUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const root = baseUrl.replace(/\/$/, "");
  if (protocol === "anthropic-messages") return `${root.endsWith("/v1") ? root : `${root}/v1`}/models`;
  return `${root}/models`;
}

function discoveryHeaders(credential: Credential | undefined, protocol: ProviderProtocol): Record<string, string> {
  if (!credential || credential.type !== "api_key" || !credential.key) return {};
  if (protocol === "google-generative-ai") return { "x-goog-api-key": credential.key };
  if (protocol === "anthropic-messages") {
    return { "x-api-key": credential.key, "anthropic-version": "2023-06-01" };
  }
  return { Authorization: `Bearer ${credential.key}` };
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

  /** 用户优先、全局兜底的 pi CredentialStore；写入始终落到用户 auth.json。 */
  createCredentialStore(userId: string): PiCredentialStore {
    if (this.virtualGlobal) {
      return new PiCredentialStore(
        this.userSpace.userAuthPath(userId),
        undefined,
        (providerId) => {
          const snapshot = this.virtualGlobal;
          if (!snapshot || !snapshot.proxiedProviders.includes(providerId)) return undefined;
          return { type: "api_key", key: snapshot.proxyToken };
        },
      );
    }
    return new PiCredentialStore(
      this.userSpace.userAuthPath(userId),
      this.userSpace.globalAuthPath(),
    );
  }

  /** 只读全局 CredentialStore，用于管理员查询、校验与自检，不触碰任何用户目录。 */
  private createReadOnlyGlobalCredentialStore(): CredentialStore {
    const globalAuthPath = this.userSpace.globalAuthPath();
    return {
      async read(providerId: string): Promise<Credential | undefined> {
        return readStoredCredential(providerId, globalAuthPath);
      },
      async list(): Promise<readonly CredentialInfo[]> {
        const { data } = await readJsonStrict<Record<string, Credential>>(globalAuthPath, "全局 auth.json");
        return Object.entries(data).map(([providerId, cred]) => ({ providerId, type: cred.type }));
      },
      async modify(): Promise<Credential | undefined> {
        throw new Error("只读全局凭据存储不支持直接修改。");
      },
      async delete(): Promise<void> {
        throw new Error("只读全局凭据存储不支持直接删除。");
      },
    };
  }

  /** 创建仅包含内置供应商 + 全局配置的 ModelRuntime（不写 models-store.json）。 */
  async createGlobalModelRuntime(): Promise<ModelRuntime> {
    const globalPath = this.userSpace.globalModelsPath();
    const { exists } = await readJsonStrict<ModelsConfig>(globalPath, "全局 models.json");
    return ModelRuntime.create({
      credentials: this.createReadOnlyGlobalCredentialStore(),
      modelsPath: exists ? globalPath : null,
      modelsStore: NOOP_MODELS_STORE,
      refreshOnCreate: false,
    });
  }

  /**
   * 合并全局 + 用户 models.json，返回应传给 ModelRuntime 的 modelsPath。
   * - 两者都无 → null（仅内置模型）
   * - 仅全局 → 全局路径（无需合并文件）
   * - 有用户配置 → 写入用户目录下 models.merged.json 后返回
   */
  async resolveModelsPath(userId: string): Promise<string | null> {
    const userPath = this.userSpace.userModelsPath(userId);
    const userFile = await readJsonStrict<ModelsConfig>(userPath, "用户 models.json");
    const userConfig = userFile.data;

    if (this.virtualGlobal) {
      const userAuthPath = this.userSpace.userAuthPath(userId);
      const filteredGlobalProviders: Record<string, StoredProviderEntry> = {};
      for (const [id, entry] of Object.entries(this.virtualGlobal.providers)) {
        // 若该条目只是内置供应商的代理重定向，且用户已配置个人凭据，则保留直连官方上游
        const isBuiltInProxyOverride = !entry.api && !(entry.models && entry.models.length > 0);
        if (isBuiltInProxyOverride && readStoredCredential(id, userAuthPath)) {
          continue;
        }
        filteredGlobalProviders[id] = entry;
      }
      const mergedProviders = {
        ...filteredGlobalProviders,
        ...(userConfig.providers ?? {}),
      };
      if (Object.keys(mergedProviders).length === 0) return null;
      const merged: ModelsConfig = {
        ...(this.virtualGlobal.defaultModel ? { defaultModel: this.virtualGlobal.defaultModel } : {}),
        providers: mergedProviders,
      };
      const mergedPath = this.userSpace.mergedModelsPath(userId);
      await writeJsonAtomic(mergedPath, merged, 0o600);
      return mergedPath;
    }

    const globalPath = this.userSpace.globalModelsPath();
    const globalFile = await readJsonStrict<ModelsConfig>(globalPath, "全局 models.json");
    const globalConfig = globalFile.data;
    const hasUserProviders = Boolean(userConfig.providers && Object.keys(userConfig.providers).length > 0);
    const hasGlobalProviders = Boolean(globalConfig.providers && Object.keys(globalConfig.providers).length > 0);

    if (!hasUserProviders) {
      return hasGlobalProviders ? globalPath : null;
    }

    const merged: ModelsConfig = {
      ...globalConfig,
      providers: {
        ...(globalConfig.providers ?? {}),
        ...(userConfig.providers ?? {}), // 用户覆盖同名 provider
      },
    };

    const mergedPath = this.userSpace.mergedModelsPath(userId);
    await writeJsonAtomic(mergedPath, merged, 0o600);
    return mergedPath;
  }

  /** 为用户创建 ModelRuntime（认证 + 模型配置 + 目录缓存均按用户隔离） */
  async createModelRuntime(userId: string): Promise<ModelRuntime> {
    const modelsPath = await this.resolveModelsPath(userId);
    return ModelRuntime.create({
      credentials: this.createCredentialStore(userId),
      modelsPath,
      modelsStorePath: `${this.userSpace.agentDir(userId)}/models-store.json`,
      refreshOnCreate: false,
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

  /** 原子更新全局 models.json，并用 pi ModelRuntime 做权威校验；校验失败自动回滚。 */
  private async updateGlobalModelsAtomic<T>(
    mutator: (current: ModelsConfig) => Promise<{ next: ModelsConfig; result: T }> | { next: ModelsConfig; result: T },
  ): Promise<T> {
    return this.serializedGlobal(async () => {
      const path = this.userSpace.globalModelsPath();
      const { exists, data: original } = await readJsonStrict<ModelsConfig>(path, "全局 models.json");
      const working: ModelsConfig = structuredClone(original);
      const { next, result } = await mutator(working);
      const normalized: ModelsConfig = {
        ...next,
        providers: next.providers ?? {},
      };
      await writeJsonAtomic(path, normalized, 0o600);
      try {
        const runtime = await this.createGlobalModelRuntime();
        if (runtime.getError()) throw new Error(runtime.getError());
      } catch (error) {
        if (exists) await writeJsonAtomic(path, original, 0o600);
        else await unlink(path).catch(() => undefined);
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
    const runtime = await this.createGlobalModelRuntime();
    if (runtime.getError()) throw new Error(runtime.getError());
    const model = runtime.getModel(provider, modelId);
    if (!model) {
      throw new Error(`模型不存在: ${trimmed}。请先确认内置供应商或通过 di admin provider add 添加自定义供应商。`);
    }
    const authenticated =
      runtime.hasConfiguredAuth(model.provider) || (await runtime.checkAuth(model.provider)) !== undefined;
    const canonical = `${model.provider}/${model.id}`;
    await this.updateGlobalModelsAtomic((current) => {
      current.defaultModel = canonical;
      return { next: current, result: undefined };
    });
    return { defaultModel: canonical, authenticated };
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

    const existingRuntime = await this.createGlobalModelRuntime();
    const { data: existingFile } = await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json");
    const existingEntry = existingFile.providers?.[id];
    const isExistingCustom = Boolean(existingEntry && (existingEntry.api || (existingEntry.models && existingEntry.models.length > 0)));
    if (existingRuntime.getProvider(id) && !isExistingCustom) {
      throw new Error(`“${id}” 是 pi 内置供应商；如需修改其 Base URL，请使用 provider override，或改用自定义名称（如 ${id}-proxy）。`);
    }

    await this.updateGlobalModelsAtomic((current) => {
      const providers = { ...(current.providers ?? {}) };
      providers[id] = {
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        baseUrl,
        api: protocol as Api,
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
    const existingRuntime = await this.createGlobalModelRuntime();
    const { data: existingFile } = await readJsonStrict<ModelsConfig>(this.userSpace.globalModelsPath(), "全局 models.json");
    const existingEntry = existingFile.providers?.[id];
    const isExistingCustom = Boolean(existingEntry && (existingEntry.api || (existingEntry.models && existingEntry.models.length > 0)));
    if (isExistingCustom) {
      throw new Error(`“${id}” 是自定义供应商，请使用 provider add 更新其配置。`);
    }
    const builtIn = existingRuntime.getProvider(id);
    if (!builtIn) {
      throw new Error(`未找到内置供应商: ${id}。自定义供应商请使用 provider add。`);
    }

    await this.updateGlobalModelsAtomic((current) => {
      const providers = { ...(current.providers ?? {}) };
      providers[id] = { baseUrl };
      return { next: { ...current, providers }, result: undefined };
    });

    const runtime = await this.createGlobalModelRuntime();
    return {
      id,
      name: builtIn.name,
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
    if (!input.allowPrivate) {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") throw new Error("自动发现默认仅允许公网 HTTPS 地址；内网或本机服务请显式传入 --allow-private。");
      const addresses = await lookup(parsed.hostname, { all: true, verbatim: true });
      if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
        throw new Error("自动发现默认拒绝访问本机或内网地址；如确需探测内网服务请显式传入 --allow-private。");
      }
    }
    const credential = input.providerId
      ? readStoredCredential(normalizeProviderId(input.providerId), this.userSpace.globalAuthPath())
      : undefined;
    const response = await fetch(url, {
      headers: { Accept: "application/json", ...discoveryHeaders(credential, protocol) },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`模型发现请求失败: HTTP ${response.status}`);
    return extractDiscoveredModels(await response.json());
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
