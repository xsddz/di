import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readStoredCredential, type Api, type Credential } from "../sdk/pi-sdk.js";
import type {
  ProviderDraft,
  ProviderInfo,
  ProviderManagement,
  ProviderManagementCapabilities,
  ProviderProtocol,
  ProviderProtocolChoice,
  UserModelDefinition,
  UserProviderConfig,
} from "../../../ports/provider/provider-management.js";
import { pinnedPublicHttpsGetJson, resolveLiteralDiscoveryKey } from "../config/pinned-discovery-http.js";
import type { ModelsConfig, PiConfigService, StoredModelEntry } from "../config/pi-config-service.js";
import type { UserSpace } from "../../../domain/userspace/user-space.js";

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SUPPORTED_APIS = new Set<Api>([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);
const PENDING_TTL_MS = 10 * 60 * 1000;

const API_ALIASES: Record<string, Api> = {
  "openai-chat": "openai-completions",
  "openai-completions": "openai-completions",
  "openai-responses": "openai-responses",
  anthropic: "anthropic-messages",
  "anthropic-messages": "anthropic-messages",
  gemini: "google-generative-ai",
  google: "google-generative-ai",
  "google-generative-ai": "google-generative-ai",
};

interface PiProviderConfig {
  name?: string;
  baseUrl?: string;
  api?: Api;
  authHeader?: boolean;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: UserModelDefinition[];
  [key: string]: unknown;
}

interface UserModelsConfig {
  providers?: Record<string, PiProviderConfig>;
  [key: string]: unknown;
}

interface PendingDraft extends ProviderDraft {
  userId: string;
}

interface PendingProtocolChoice extends ProviderProtocolChoice {
  userId: string;
  operation: "add" | "edit";
  requestedModels: string[];
}

interface PendingStateFile {
  draft?: PendingDraft;
  protocol?: PendingProtocolChoice;
}

async function readModels(path: string): Promise<UserModelsConfig> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as UserModelsConfig;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
}

async function writeModels(path: string, config: UserModelsConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(config, null, 2), { encoding: "utf-8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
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

function normalizeModelIds(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, 200);
}

function discoveryUrl(baseUrl: string, api: Api): string | undefined {
  const parsed = new URL(baseUrl);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (api === "openai-completions" || api === "openai-responses" || api === "google-generative-ai") {
    parsed.pathname = `${path}/models`;
    return parsed.toString();
  }
  if (api === "anthropic-messages") {
    parsed.pathname = `${path.endsWith("/v1") ? path : `${path}/v1`}/models`;
    return parsed.toString();
  }
  return undefined;
}

function extractModels(payload: unknown): UserModelDefinition[] {
  const object = payload as { data?: unknown; models?: unknown } | undefined;
  const list = Array.isArray(object?.data)
    ? object.data
    : Array.isArray(object?.models)
      ? object.models
      : [];
  const models = new Map<string, UserModelDefinition>();
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) models.set(id, { id });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const entry = item as {
      id?: unknown;
      name?: unknown;
      displayName?: unknown;
      display_name?: unknown;
    };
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

function authHeaders(credential: Credential | undefined, api: Api): Record<string, string> {
  if (!credential || credential.type !== "api_key") return {};
  const key = resolveLiteralDiscoveryKey(credential.key);
  if (!key) return {};
  if (api === "google-generative-ai") return { "x-goog-api-key": key };
  if (api === "anthropic-messages") return {
    "x-api-key": key,
    "anthropic-version": "2023-06-01",
  };
  return { Authorization: `Bearer ${key}` };
}

export class PiProviderManagement implements ProviderManagement {
  readonly id = "pi";
  readonly capabilities: ProviderManagementCapabilities = {
    list: true, customProviders: true, builtInOverrides: true, discovery: true,
  };
  private static readonly userModelChains = new Map<string, Promise<unknown>>();
  private readonly pending = new Map<string, PendingDraft>();
  private readonly pendingProtocols = new Map<string, PendingProtocolChoice>();

  constructor(
    private readonly userSpace: UserSpace,
    private readonly config: PiConfigService,
  ) {}

  private serializedUserModels<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const key = resolve(this.userSpace.userModelsPath(userId));
    const previous = PiProviderManagement.userModelChains.get(key) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    const tail = result.catch(() => undefined);
    PiProviderManagement.userModelChains.set(key, tail);
    void tail.finally(() => {
      if (PiProviderManagement.userModelChains.get(key) === tail) {
        PiProviderManagement.userModelChains.delete(key);
      }
    });
    return result;
  }

  private pendingStatePath(userId: string): string {
    return join(this.userSpace.agentDir(userId), ".pending-provider.json");
  }

  private readPendingState(userId: string): PendingStateFile {
    const path = this.pendingStatePath(userId);
    if (!existsSync(path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as PendingStateFile;
      const now = Date.now();
      const draft = parsed.draft && parsed.draft.userId === userId && parsed.draft.expiresAt > now ? parsed.draft : undefined;
      const protocol = parsed.protocol && parsed.protocol.userId === userId && parsed.protocol.expiresAt > now ? parsed.protocol : undefined;
      return { draft, protocol };
    } catch {
      return {};
    }
  }

  private writePendingState(userId: string, state: PendingStateFile): void {
    const path = this.pendingStatePath(userId);
    if (!state.draft && !state.protocol) {
      try { unlinkSync(path); } catch { /* ignore */ }
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf-8", mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw error;
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [token, draft] of this.pending) {
      if (draft.expiresAt <= now) this.pending.delete(token);
    }
    for (const [token, choice] of this.pendingProtocols) {
      if (choice.expiresAt <= now) this.pendingProtocols.delete(token);
    }
  }

  async list(userId: string): Promise<ProviderInfo[]> {
    const config = await readModels(this.userSpace.userModelsPath(userId));
    const runtime = await this.config.createModelRuntime(userId);
    return Object.entries(config.providers ?? {}).map(([id, provider]) => ({
      id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      protocol: provider.api as ProviderProtocol | undefined,
      authHeader: provider.authHeader,
      models: provider.models ?? [],
      authConfigured: runtime.getProviderAuthStatus(id).configured,
      builtInOverride: !provider.api && !provider.models,
    }));
  }

  async get(userId: string, providerId: string): Promise<ProviderInfo | undefined> {
    const id = providerId.trim().toLowerCase();
    return (await this.list(userId)).find((provider) => provider.id === id);
  }

  private async discover(
    userId: string,
    providerId: string,
    api: Api,
    baseUrl: string,
  ): Promise<{ models: UserModelDefinition[]; status: ProviderDraft["discovery"]; error?: string }> {
    const url = discoveryUrl(baseUrl, api);
    if (!url) return { models: [], status: "unsupported" };
    // 安全边界：自动发现只能使用当前用户自己保存的凭据，绝不携带全局管理员凭据或宿主机环境变量密钥
    const credential = readStoredCredential(providerId, this.userSpace.userAuthPath(userId));
    try {
      const payload = await pinnedPublicHttpsGetJson(
        url,
        { Accept: "application/json", ...authHeaders(credential, api) },
        {
          timeoutMs: 10_000,
          nonHttpsMessage: "自动发现仅访问公网 HTTPS 地址",
          privateIpMessage: "自动发现拒绝访问本机、内网或保留地址",
        },
      );
      return { models: extractModels(payload), status: "success" };
    } catch (error) {
      return {
        models: [],
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private inferApi(baseUrl: string): Api | undefined {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic-messages";
    if (host === "generativelanguage.googleapis.com") return "google-generative-ai";
    return undefined;
  }

  async prepareAuto(
    userId: string,
    operation: "add" | "edit",
    providerId: string,
    baseUrlValue: string,
    requestedModelIds: string[],
  ): Promise<ProviderDraft | ProviderProtocolChoice> {
    this.sweep();
    const id = providerId.trim().toLowerCase();
    if (!PROVIDER_ID_PATTERN.test(id)) throw new Error("Provider ID 只能包含小写字母、数字、点、下划线和连字符。");
    const baseUrl = normalizeBaseUrl(baseUrlValue);
    const current = await this.get(userId, id);
    if (operation === "add" && current) throw new Error(`供应商已存在: ${id}`);
    const runtime = await this.config.createModelRuntime(userId);
    const registered = runtime.getProvider(id);
    if (operation === "add" && registered) {
      throw new Error(`“${id}”是 pi 已注册供应商；使用 /provider edit ${id} <Base URL> 创建用户覆盖，或 /provider auth ${id} 配置认证。`);
    }
    if (operation === "edit" && !current && !registered) throw new Error(`供应商不存在: ${id}`);
    const normalizedRequested = normalizeModelIds(requestedModelIds);
    const isGlobalCustom = await this.config.isGlobalCustomProvider(id);
    const preserveBuiltInModels =
      operation === "edit" &&
      Boolean(registered) &&
      !isGlobalCustom &&
      (!current || current.builtInOverride) &&
      normalizedRequested.length === 0;
    const registeredApi = registered?.getModels()[0]?.api;
    const effectiveRequested =
      operation === "edit" && isGlobalCustom && !current && normalizedRequested.length === 0
        ? (registered?.getModels().map((item) => item.id) ?? [])
        : normalizedRequested;
    const api = current?.protocol ?? registeredApi ?? this.inferApi(baseUrl);
    if (api) return this.prepare(userId, operation, id, api, baseUrl, effectiveRequested, preserveBuiltInModels);

    const choice: PendingProtocolChoice = {
      kind: "protocol-choice",
      userId,
      operation,
      providerId: id,
      baseUrl,
      requestedModels: normalizedRequested,
      token: `pp_${randomUUID()}`,
      expiresAt: Date.now() + PENDING_TTL_MS,
    };
    for (const [token, item] of this.pendingProtocols) {
      if (item.userId === userId) this.pendingProtocols.delete(token);
    }
    this.pendingProtocols.set(choice.token, choice);
    const state = this.readPendingState(userId);
    this.writePendingState(userId, { ...state, protocol: choice });
    return choice;
  }

  async chooseProtocol(userId: string, token: string, apiValue: string): Promise<ProviderDraft> {
    this.sweep();
    const persisted = this.readPendingState(userId);
    const choice = this.pendingProtocols.get(token) ?? (persisted.protocol?.token === token ? persisted.protocol : undefined);
    if (!choice || choice.userId !== userId) throw new Error("协议选择请求不存在或已过期。");
    const api = API_ALIASES[apiValue.trim().toLowerCase()];
    if (!api) throw new Error("不支持的接口兼容类型。");
    this.pendingProtocols.delete(token);
    if (persisted.protocol?.token === token) {
      this.writePendingState(userId, { ...persisted, protocol: undefined });
    }
    return this.prepare(
      userId,
      choice.operation,
      choice.providerId,
      api,
      choice.baseUrl,
      choice.requestedModels,
      false,
    );
  }

  private async prepare(
    userId: string,
    operation: "add" | "edit",
    providerId: string,
    apiValue: string,
    baseUrlValue: string,
    requestedModelIds: string[],
    preserveBuiltInModels = false,
  ): Promise<ProviderDraft> {
    this.sweep();
    const id = providerId.trim().toLowerCase();
    if (!PROVIDER_ID_PATTERN.test(id)) throw new Error("Provider ID 只能包含小写字母、数字、点、下划线和连字符。");
    if (!preserveBuiltInModels && !SUPPORTED_APIS.has(apiValue as Api)) throw new Error("不支持的 API 类型。");
    const api = apiValue as Api;
    const baseUrl = normalizeBaseUrl(baseUrlValue);
    const current = await this.get(userId, id);
    if (operation === "add" && current) throw new Error(`供应商已存在: ${id}`);
    const runtime = await this.config.createModelRuntime(userId);

    const requestedModels = normalizeModelIds(
      requestedModelIds.length > 0
        ? requestedModelIds
        : operation === "edit"
          ? (current?.models ?? []).map((model) => model.id)
          : [],
    );
    const discovered = preserveBuiltInModels
      ? { models: [], status: "unsupported" as const }
      : await this.discover(userId, id, api, baseUrl);
    const discoveredIds = new Set(discovered.models.map((model) => model.id));
    const models = preserveBuiltInModels
      ? []
      : discovered.status === "success"
        ? [...discovered.models, ...requestedModels
            .filter((modelId) => !discoveredIds.has(modelId))
            .map((modelId) => ({ id: modelId }))]
        : requestedModels.map((modelId) => ({ id: modelId }));
    const draft: PendingDraft = {
      kind: "draft",
      userId,
      operation,
      providerId: id,
      protocol: api as ProviderProtocol,
      baseUrl,
      requestedModels,
      models,
      discovery: discovered.status,
      discoveryError: discovered.error,
      missingRequestedModels: discovered.status === "success"
        ? requestedModels.filter((modelId) => !discoveredIds.has(modelId))
        : [],
      authConfigured: current?.authConfigured ?? runtime.getProviderAuthStatus(id).configured,
      preserveBuiltInModels,
      token: `pv_${randomUUID()}`,
      expiresAt: Date.now() + PENDING_TTL_MS,
    };
    for (const [token, item] of this.pending) {
      if (item.userId === userId) this.pending.delete(token);
    }
    this.pending.set(draft.token, draft);
    const state = this.readPendingState(userId);
    this.writePendingState(userId, { ...state, draft });
    return draft;
  }

  async commit(userId: string, token: string): Promise<ProviderInfo> {
    this.sweep();
    const persisted = this.readPendingState(userId);
    const draft = this.pending.get(token) ?? (persisted.draft?.token === token ? persisted.draft : undefined);
    if (!draft || draft.userId !== userId) throw new Error("供应商配置请求不存在或已过期。");
    this.pending.delete(token);
    if (persisted.draft?.token === token) {
      this.writePendingState(userId, { ...persisted, draft: undefined });
    }
    return this.serializedUserModels(userId, async () => {
      const path = this.userSpace.userModelsPath(userId);
      const original = await readModels(path);
      const providers = { ...(original.providers ?? {}) };
      const existing = providers[draft.providerId];
      const preservedMeta: Partial<PiProviderConfig> = existing
        ? {
            ...(existing.name !== undefined ? { name: existing.name } : {}),
            ...(existing.authHeader !== undefined ? { authHeader: existing.authHeader } : {}),
            ...(existing.headers !== undefined ? { headers: existing.headers } : {}),
            ...(existing.compat !== undefined ? { compat: existing.compat } : {}),
          }
        : {};
      const providerConfig: PiProviderConfig = draft.preserveBuiltInModels
        ? { ...preservedMeta, baseUrl: draft.baseUrl }
        : {
            ...preservedMeta,
            baseUrl: draft.baseUrl,
            api: draft.protocol as Api,
            models: draft.models,
          };
      providers[draft.providerId] = providerConfig;
      const config: UserModelsConfig = { ...original, providers };

      // 先在临时合并文件上经 pi ModelRuntime 权威校验，通过后再原子写入线上 models.json（绝不污染线上或合并缓存）。
      const candidateProviders: Record<string, import("../config/pi-config-service.js").StoredProviderEntry> = {};
      for (const [key, value] of Object.entries(config.providers ?? {})) {
        const { models, ...rest } = value;
        candidateProviders[key] = {
          ...rest,
          ...(models
            ? {
                models: models.map(
                  (item): StoredModelEntry => ({
                    id: item.id,
                    ...(item.name !== undefined ? { name: item.name } : {}),
                  }),
                ),
              }
            : {}),
        };
      }
      const candidateForValidation: ModelsConfig = { ...config, providers: candidateProviders };
      const runtime = await this.config.validateUserModelsCandidate(userId, candidateForValidation);
      await writeModels(path, config);
      return {
        id: draft.providerId,
        name: providerConfig.name,
        baseUrl: providerConfig.baseUrl,
        protocol: providerConfig.api as ProviderProtocol | undefined,
        authHeader: providerConfig.authHeader,
        models: providerConfig.models ?? [],
        authConfigured: runtime.getProviderAuthStatus(draft.providerId).configured,
        builtInOverride: draft.preserveBuiltInModels,
      };
    });
  }

  async cancel(userId: string, token: string): Promise<boolean> {
    this.sweep();
    const persisted = this.readPendingState(userId);
    const draft = this.pending.get(token) ?? (persisted.draft?.token === token ? persisted.draft : undefined);
    if (draft && draft.userId === userId) {
      this.pending.delete(token);
      if (persisted.draft?.token === token) {
        this.writePendingState(userId, { ...persisted, draft: undefined });
      }
      return true;
    }
    const protocol = this.pendingProtocols.get(token) ?? (persisted.protocol?.token === token ? persisted.protocol : undefined);
    if (protocol && protocol.userId === userId) {
      this.pendingProtocols.delete(token);
      if (persisted.protocol?.token === token) {
        this.writePendingState(userId, { ...persisted, protocol: undefined });
      }
      return true;
    }
    return false;
  }

  async remove(userId: string, providerId: string): Promise<boolean> {
    const id = providerId.trim().toLowerCase();
    return this.serializedUserModels(userId, async () => {
      const path = this.userSpace.userModelsPath(userId);
      const config = await readModels(path);
      if (!config.providers?.[id]) return false;
      delete config.providers[id];
      await writeModels(path, config);
      return true;
    });
  }

  async reset(userId: string, providerId: string): Promise<boolean> {
    const id = providerId.trim().toLowerCase();
    const current = await this.get(userId, id);
    if (!current) return false;
    if (!current.builtInOverride) throw new Error("自定义供应商不能 reset；请使用 /provider remove。");
    return this.remove(userId, id);
  }
}
