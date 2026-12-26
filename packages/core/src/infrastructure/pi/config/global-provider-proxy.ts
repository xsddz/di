/**
 * GlobalProviderProxy：控制面本地流式 LLM 鉴权代理。
 *
 * 在 Linux os-user 隔离模式下：
 * - 仅监听 127.0.0.1 随机空闲端口；
 * - 为每个活跃用户签发独立临时 Token，Worker 进程永远不接触全局 auth.json 或管理员 API Key；
 * - 收到带合法临时 Token 的请求时，在控制面通过 ModelRuntime.getAuth() 注入真实上游凭据，
 *   并按块流式透传上游 HTTP/SSE 响应。
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ModelRuntime } from "../sdk/pi-sdk.js";
import type { PiConfigService, StoredProviderEntry, VirtualGlobalConfig } from "./pi-config-service.js";

interface ProxyRoute {
  providerId: string;
  upstreamBaseUrl: string;
  extraHeaders?: Record<string, string>;
}

interface CachedGlobalState {
  version: string;
  runtime: ModelRuntime;
  defaultModel?: string;
  routes: Map<string, ProxyRoute>;
  sanitizedProviders: Record<string, StoredProviderEntry>;
  directBaseUrls: Record<string, string>;
  proxiedProviders: string[];
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

function stripSecretFields(entry: StoredProviderEntry, targetBaseUrl: string): StoredProviderEntry {
  const sanitizedModels = entry.models?.map((model) => {
    const { headers: _headers, baseUrl: _baseUrl, apiKey: _apiKey, ...rest } = model;
    return rest;
  });
  const cleaned: StoredProviderEntry = {
    ...(entry.name ? { name: entry.name } : {}),
    baseUrl: targetBaseUrl,
    ...(entry.api ? { api: entry.api } : {}),
    ...(entry.authHeader !== undefined ? { authHeader: entry.authHeader } : {}),
    ...(entry.compat !== undefined ? { compat: entry.compat } : {}),
    ...(sanitizedModels ? { models: sanitizedModels } : {}),
  };
  return cleaned;
}

type TokenCarrier = "bearer" | "x-api-key" | "x-goog-api-key" | "query-key";

function extractIncomingToken(
  req: IncomingMessage,
  parsedUrl: URL,
  isKnownToken: (candidate: string) => boolean,
): { token?: string; carrier?: TokenCarrier } {
  const candidates: Array<{ token: string; carrier: TokenCarrier }> = [];
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) candidates.push({ token: match[1].trim(), carrier: "bearer" });
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    candidates.push({ token: xApiKey.trim(), carrier: "x-api-key" });
  }
  const xGoog = req.headers["x-goog-api-key"];
  if (typeof xGoog === "string" && xGoog.trim()) {
    candidates.push({ token: xGoog.trim(), carrier: "x-goog-api-key" });
  }
  const queryKey = parsedUrl.searchParams.get("key");
  if (queryKey?.trim()) {
    candidates.push({ token: queryKey.trim(), carrier: "query-key" });
  }
  const matched = candidates.find((item) => isKnownToken(item.token));
  return matched ?? candidates[0] ?? {};
}

function parseConnectionHeaderTokens(header: string | string[] | undefined): Set<string> {
  const tokens = new Set<string>();
  const values = Array.isArray(header) ? header : header ? [header] : [];
  for (const raw of values) {
    for (const token of raw.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) tokens.add(normalized);
    }
  }
  return tokens;
}

const DEFAULT_MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Proxy request body exceeds limit (${limitBytes} bytes).`);
    this.name = "PayloadTooLargeError";
  }
}

function readRequestBody(req: IncomingMessage, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request aborted."));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      signal?.removeEventListener("abort", onSignalAbort);
    };
    const finish = (err?: Error, result?: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(result!);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.resume();
        finish(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(undefined, Buffer.concat(chunks, total));
    const onError = (err: Error) => finish(err);
    const onAborted = () => finish(new Error("Request aborted by client."));
    const onSignalAbort = () => {
      req.destroy();
      finish(new Error("Request aborted."));
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
    signal?.addEventListener("abort", onSignalAbort, { once: true });
  });
}

function waitForDrain(res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted || res.destroyed || res.writableEnded) {
      resolve(false);
      return;
    }
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClosed);
      res.off("error", onClosed);
      signal.removeEventListener("abort", onClosed);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onClosed = () => {
      cleanup();
      resolve(false);
    };
    res.once("drain", onDrain);
    res.once("close", onClosed);
    res.once("error", onClosed);
    signal.addEventListener("abort", onClosed, { once: true });
  });
}

function assertSafeProxyRestPath(restPath: string): void {
  if (/[\x00\\]/.test(restPath) || /%2f|%5c|%00/i.test(restPath)) {
    throw new Error("Invalid proxy path.");
  }
  const segments = restPath.split("/");
  for (const raw of segments) {
    if (!raw) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new Error("Malformed proxy path.");
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      throw new Error("Path traversal is not allowed.");
    }
  }
}

function joinUpstreamUrl(baseUrl: string, restPath: string, searchParams: URLSearchParams): string {
  assertSafeProxyRestPath(restPath);
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const suffix = restPath.startsWith("/") ? restPath : `/${restPath}`;
  const reservedQueryKeys = new Set(parsed.searchParams.keys());
  parsed.pathname = `${basePath}${suffix === "/" && basePath ? "" : suffix}`;
  if (basePath && parsed.pathname !== basePath && !parsed.pathname.startsWith(`${basePath}/`)) {
    throw new Error("Upstream path escapes configured base path.");
  }
  for (const [key, value] of searchParams.entries()) {
    if (reservedQueryKeys.has(key)) continue;
    parsed.searchParams.append(key, value);
  }
  return parsed.toString();
}

export class GlobalProviderProxy {
  private server: Server | null = null;
  private startingPromise: Promise<void> | null = null;
  private stopped = false;
  private boundPort = 0;
  private readonly userByToken = new Map<string, string>();
  private readonly tokenByUser = new Map<string, string>();
  private readonly activeRequests = new Map<string, Set<AbortController>>();
  private cachedState: CachedGlobalState | null = null;

  private readonly maxRequestBodyBytes: number;

  constructor(
    private readonly configService: PiConfigService,
    options: { maxRequestBodyBytes?: number } = {},
  ) {
    this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  }

  get baseUrl(): string {
    if (!this.server || this.boundPort === 0) {
      throw new Error("GlobalProviderProxy 尚未启动。");
    }
    return `http://127.0.0.1:${this.boundPort}`;
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (this.server) return;
    if (this.startingPromise) return this.startingPromise;
    this.startingPromise = (async () => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (this.stopped) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return;
      }
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        server.close();
        throw new Error("无法获取 GlobalProviderProxy 本地监听端口。");
      }
      this.server = server;
      this.boundPort = addr.port;
    })().finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const controllers of this.activeRequests.values()) {
      for (const controller of controllers) controller.abort();
    }
    this.activeRequests.clear();
    this.userByToken.clear();
    this.tokenByUser.clear();
    const prevState = this.cachedState;
    this.cachedState = null;
    if (this.startingPromise) {
      await this.startingPromise.catch(() => undefined);
    }
    const server = this.server;
    this.server = null;
    this.boundPort = 0;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    await prevState?.runtime.settleCredentialWrites?.().catch(() => undefined);
  }

  /** 为指定用户签发（或复用）临时代理 Token。 */
  issueToken(userId: string): string {
    const existing = this.tokenByUser.get(userId);
    if (existing) return existing;
    const token = `di_px_${randomBytes(32).toString("hex")}`;
    this.tokenByUser.set(userId, token);
    this.userByToken.set(token, userId);
    return token;
  }

  /** 立即吊销指定用户的临时代理 Token 并中止其在途上游请求。 */
  revokeUser(userId: string): void {
    const token = this.tokenByUser.get(userId);
    if (token) {
      this.tokenByUser.delete(userId);
      this.userByToken.delete(token);
    }
    const controllers = this.activeRequests.get(userId);
    if (controllers) {
      for (const controller of controllers) controller.abort();
      this.activeRequests.delete(userId);
    }
  }

  private async ensureGlobalState(): Promise<CachedGlobalState> {
    const version = await this.configService.getGlobalConfigVersion();
    if (this.cachedState && this.cachedState.version === version) {
      return this.cachedState;
    }
    const [globalConfig, runtime] = await Promise.all([
      this.configService.readGlobalModelsConfig(),
      this.configService.createGlobalModelRuntime({ allowOAuthRefresh: true }),
    ]);
    const available = await runtime.getAvailable();
    const firstModelByProvider = new Map<string, (typeof available)[number]>();
    for (const model of available) {
      if (!firstModelByProvider.has(model.provider)) {
        firstModelByProvider.set(model.provider, model);
      }
    }

    const routes = new Map<string, ProxyRoute>();
    const sanitizedProviders: Record<string, StoredProviderEntry> = {};
    const directBaseUrls: Record<string, string> = {};
    const proxiedProviders: string[] = [];
    const customProviders = globalConfig.providers ?? {};

    for (const provider of runtime.getProviders()) {
      const id = provider.id;
      const customEntry = customProviders[id];
      const hasAuth = runtime.hasConfiguredAuth(id) || firstModelByProvider.has(id);
      if (!hasAuth && !customEntry) continue;

      const sampleModel = firstModelByProvider.get(id) ?? runtime.getModels(id)[0];
      const upstreamBaseUrl = customEntry?.baseUrl?.trim() || sampleModel?.baseUrl?.trim();
      if (!upstreamBaseUrl) continue;

      const proxyEndpoint = `${this.baseUrl}/p/${encodeURIComponent(id)}`;
      const extraHeaders =
        customEntry && typeof customEntry.headers === "object" && customEntry.headers !== null && !Array.isArray(customEntry.headers)
          ? Object.fromEntries(
              Object.entries(customEntry.headers as Record<string, unknown>)
                .filter(([, v]) => typeof v === "string")
                .map(([k, v]) => [k, v as string]),
            )
          : undefined;
      const hasExtraHeaders = Boolean(extraHeaders && Object.keys(extraHeaders).length > 0);

      if (hasAuth) {
        routes.set(id, {
          providerId: id,
          upstreamBaseUrl,
          ...(hasExtraHeaders ? { extraHeaders } : {}),
        });
        if (customEntry) {
          sanitizedProviders[id] = stripSecretFields(customEntry, proxyEndpoint);
          if (!hasExtraHeaders) {
            directBaseUrls[id] = upstreamBaseUrl;
          }
        } else {
          sanitizedProviders[id] = { baseUrl: proxyEndpoint };
        }
        proxiedProviders.push(id);
      } else if (customEntry) {
        // 全局未配置凭据的自定义供应商不经过代理，保留真实上游 URL 便于用户使用个人凭据直连
        sanitizedProviders[id] = stripSecretFields(customEntry, upstreamBaseUrl);
      }
    }

    const state: CachedGlobalState = {
      version,
      runtime,
      defaultModel: typeof globalConfig.defaultModel === "string" ? globalConfig.defaultModel.trim() || undefined : undefined,
      routes,
      sanitizedProviders,
      directBaseUrls,
      proxiedProviders,
    };
    this.cachedState = state;
    return state;
  }

  /** 为指定用户的降权 Worker 生成零密钥脱敏全局配置快照。 */
  async buildWorkerSnapshot(userId: string): Promise<VirtualGlobalConfig> {
    if (!this.server) await this.start();
    const state = await this.ensureGlobalState();
    const proxyToken = this.issueToken(userId);
    return {
      version: state.version,
      ...(state.defaultModel ? { defaultModel: state.defaultModel } : {}),
      providers: structuredClone(state.sanitizedProviders),
      ...(Object.keys(state.directBaseUrls).length > 0 ? { directBaseUrls: { ...state.directBaseUrls } } : {}),
      proxiedProviders: [...state.proxiedProviders],
      proxyToken,
    };
  }

  private sendJsonError(res: ServerResponse, status: number, message: string): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    const payload = JSON.stringify({ error: { message } });
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", this.baseUrl);
    } catch {
      this.sendJsonError(res, 400, "Invalid request URL.");
      return;
    }

    const { token, carrier } = extractIncomingToken(req, parsedUrl, (candidate) => this.userByToken.has(candidate));
    const userId = token ? this.userByToken.get(token) : undefined;
    if (!token || !userId) {
      this.sendJsonError(res, 401, "Invalid or revoked DI proxy token.");
      return;
    }

    const pathMatch = parsedUrl.pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
    if (!pathMatch) {
      this.sendJsonError(res, 404, "Unknown DI proxy route.");
      return;
    }
    let providerId: string;
    try {
      providerId = decodeURIComponent(pathMatch[1]!);
    } catch {
      this.sendJsonError(res, 400, "Malformed provider ID.");
      return;
    }
    const restPath = pathMatch[2] || "/";
    try {
      assertSafeProxyRestPath(restPath);
    } catch (error) {
      this.sendJsonError(res, 400, error instanceof Error ? error.message : "Invalid proxy path.");
      return;
    }

    const controller = new AbortController();
    let userSet = this.activeRequests.get(userId);
    if (!userSet) {
      userSet = new Set();
      this.activeRequests.set(userId, userSet);
    }
    userSet.add(controller);
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const state = await this.ensureGlobalState();
      const route = state.routes.get(providerId);
      if (!route) {
        this.sendJsonError(res, 404, `Global provider not available in proxy: ${providerId}`);
        return;
      }

      const authResult = await state.runtime.getAuth(providerId, { signal: controller.signal });
      const realApiKey = authResult?.auth.apiKey;
      const upstreamBase = authResult?.auth.baseUrl?.trim() || route.upstreamBaseUrl;

      const forwardQuery = new URLSearchParams();
      let replacedQueryKey = false;
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        if (k === "key") {
          const trimmed = v.trim();
          if (trimmed === token || trimmed.startsWith("di_px_")) {
            if (carrier === "query-key" && realApiKey && !replacedQueryKey) {
              forwardQuery.append("key", realApiKey);
              replacedQueryKey = true;
            }
            continue;
          }
        }
        forwardQuery.append(k, v);
      }

      const reqDynamicHopByHop = parseConnectionHeaderTokens(req.headers.connection);
      const upstreamHeaders = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || reqDynamicHopByHop.has(lower)) continue;
        // 无条件剥离所有可能携带代理临时 Token 的鉴权头，避免 authHeader=true 等场景泄漏 di_px_*
        if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") continue;
        if (Array.isArray(value)) {
          for (const item of value) upstreamHeaders.append(key, item);
        } else {
          upstreamHeaders.set(key, value);
        }
      }

      if (route.extraHeaders) {
        for (const [key, value] of Object.entries(route.extraHeaders)) {
          upstreamHeaders.set(key, value);
        }
      }
      if (authResult?.auth.headers) {
        for (const [key, value] of Object.entries(authResult.auth.headers)) {
          if (typeof value === "string") upstreamHeaders.set(key, value);
        }
      }
      const hasExplicitAuthHeader =
        upstreamHeaders.has("authorization") ||
        upstreamHeaders.has("x-api-key") ||
        upstreamHeaders.has("x-goog-api-key");
      if (realApiKey && !hasExplicitAuthHeader) {
        if (carrier === "x-api-key") {
          if (realApiKey.includes("sk-ant-oat")) {
            upstreamHeaders.set("authorization", `Bearer ${realApiKey}`);
            // Worker 仅持有占位 di_px_* 令牌，Anthropic OAuth 所需的 beta 标志由代理补齐
            const existingBeta = upstreamHeaders.get("anthropic-beta") ?? "";
            const betaFlags = new Set(
              existingBeta.split(",").map((flag) => flag.trim()).filter(Boolean),
            );
            betaFlags.add("claude-code-20250219");
            betaFlags.add("oauth-2025-04-20");
            upstreamHeaders.set("anthropic-beta", [...betaFlags].join(","));
            if (!upstreamHeaders.has("x-app")) {
              upstreamHeaders.set("x-app", "cli");
            }
          } else {
            upstreamHeaders.set("x-api-key", realApiKey);
          }
        } else if (carrier === "x-goog-api-key") {
          upstreamHeaders.set("x-goog-api-key", realApiKey);
        } else if (carrier === "bearer") {
          upstreamHeaders.set("authorization", `Bearer ${realApiKey}`);
        }
      }

      const method = (req.method ?? "GET").toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD";
      const declaredLength = Number(req.headers["content-length"]);
      if (hasBody && Number.isFinite(declaredLength) && declaredLength > this.maxRequestBodyBytes) {
        this.sendJsonError(res, 413, `Proxy request body exceeds limit (${this.maxRequestBodyBytes} bytes).`);
        return;
      }
      const body = hasBody ? await readRequestBody(req, this.maxRequestBodyBytes, controller.signal) : undefined;
      const upstreamUrl = joinUpstreamUrl(upstreamBase, restPath, forwardQuery);

      const upstreamRes = await fetch(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        redirect: "error",
        ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
        signal: controller.signal,
      });

      const resDynamicHopByHop = parseConnectionHeaderTokens(upstreamRes.headers.get("connection") ?? undefined);
      const responseHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || resDynamicHopByHop.has(lower)) return;
        // fetch 自动解压 gzip/br，避免传递原始 content-encoding 导致下游再次解压失败
        if (lower === "content-encoding") return;
        responseHeaders[key] = value;
      });
      res.writeHead(upstreamRes.status, responseHeaders);

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const reader = upstreamRes.body.getReader();
      let completed = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            completed = true;
            break;
          }
          if (res.destroyed || res.writableEnded) break;
          if (!res.write(value)) {
            const drained = await waitForDrain(res, controller.signal);
            if (!drained) break;
          }
        }
      } finally {
        if (!completed) {
          controller.abort();
          await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        this.sendJsonError(res, 413, error.message);
        return;
      }
      if (controller.signal.aborted) {
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      console.warn(`[proxy] 上游供应商 ${providerId} 请求失败:`, error instanceof Error ? error.message : String(error));
      this.sendJsonError(res, 502, `Upstream provider request failed (${providerId}).`);
    } finally {
      const set = this.activeRequests.get(userId);
      set?.delete(controller);
      if (set?.size === 0) this.activeRequests.delete(userId);
    }
  }
}
