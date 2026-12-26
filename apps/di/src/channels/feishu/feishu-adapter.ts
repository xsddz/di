/**
 * 飞书渠道适配器。
 *
 * 使用官方 SDK LarkChannel：
 * - WebSocket 长连接与事件归一化
 * - replyTo 原消息回复
 * - Card 2.0 发送与原地更新
 * - card.action.trigger 模型选择回调
 * - 渠道级消息去重
 */
import * as lark from "@larksuiteoapi/node-sdk";
import type { CardActionEvent, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import type {
  ConversationScope,
  IncomingAttachment,
  IncomingMessage,
  OutgoingMessage,
  OutgoingProgress,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformMessageHandler,
  RequestInputRequest,
  SecretInputRequest,
} from "@di/core";
import {
  buildFeishuCard,
  buildPendingCard,
  buildRequestInputCard,
  buildSecretInputCard,
  deriveMarkdownExportFileName,
  FEISHU_EXPORT_REPLY_ACTION,
  hasActiveInteractiveControls,
  MAX_EXPORT_REPLY_ITEM_BYTES,
  shouldOfferExportReplyButton,
  splitOutgoingMessage,
} from "./card-renderer.js";
import {
  extractFeishuMessageText,
  feishuConversationScope,
  feishuPendingCardHint,
  feishuReplyOptions,
  shouldHandleFeishuMessage,
  shouldSendFeishuPendingCard,
} from "./feishu-policy.js";

export interface FeishuAdapterOptions {
  instanceId: string;
  appId: string;
  appSecret: string;
  groupMode?: "disabled" | "mention" | "open";
  replyInThread?: boolean;
  domain?: "feishu" | "lark";
}

const STREAM_UPDATE_INTERVAL_MS = 1_000;
const STREAM_RELAXED_INTERVAL_MS = 1_500;
const STREAM_SLOW_INTERVAL_MS = 2_500;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 30 * 1024 * 1024;
const MAX_FEISHU_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_SCOPES = 10_000;
const MAX_ACTIVE_INTERACTIVE_CARDS = 2_000;
const ACTIVE_INTERACTIVE_CARD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LARK_CACHE_ENTRIES = 12_000;
const MAX_EXPORT_REPLY_ENTRIES = 200;
const MAX_EXPORT_REPLY_TOTAL_BYTES = 10 * 1024 * 1024;
const EXPORT_REPLY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 每实例隔离的 Lark SDK 有界缓存：
 * - 彻底隔离多机器人实例之间的 `channel:seen` 去重命名空间，避免同群多机器人互相吞消息；
 * - 对字符串键实施 TTL + LRU 上限驱逐，杜绝 SDK 默认 `DefaultCache` 无限增长内存泄漏；
 * - 独立保留 Symbol 键（如 `CTenantAccessToken`），避免被消息去重突发驱逐。
 */
export class BoundedLarkCache {
  private readonly stringEntries = new Map<string, { value: unknown; expiredTime?: number }>();
  private readonly symbolEntries = new Map<symbol, { value: unknown; expiredTime?: number }>();

  constructor(private readonly maxEntries = MAX_LARK_CACHE_ENTRIES) {}

  private resolveKey(key: string | Symbol, namespace?: string): string | symbol {
    if (namespace) return `${namespace}/${String(key)}`;
    return typeof key === "symbol" ? key : String(key);
  }

  async get(key: string | Symbol, options?: { namespace?: string }): Promise<any> {
    const resolved = this.resolveKey(key, options?.namespace);
    const now = Date.now();
    if (typeof resolved === "symbol") {
      const entry = this.symbolEntries.get(resolved);
      if (!entry) return undefined;
      if (entry.expiredTime && entry.expiredTime <= now) {
        this.symbolEntries.delete(resolved);
        return undefined;
      }
      return entry.value;
    }
    const entry = this.stringEntries.get(resolved);
    if (!entry) return undefined;
    if (entry.expiredTime && entry.expiredTime <= now) {
      this.stringEntries.delete(resolved);
      return undefined;
    }
    this.stringEntries.delete(resolved);
    this.stringEntries.set(resolved, entry);
    return entry.value;
  }

  async set(
    key: string | Symbol,
    value: any,
    expiredTime?: number,
    options?: { namespace?: string },
  ): Promise<boolean> {
    const resolved = this.resolveKey(key, options?.namespace);
    if (typeof resolved === "symbol") {
      this.symbolEntries.set(resolved, { value, expiredTime });
      return true;
    }
    const now = Date.now();
    this.stringEntries.delete(resolved);
    if (this.stringEntries.size >= this.maxEntries) {
      for (const [k, item] of this.stringEntries) {
        if (item.expiredTime && item.expiredTime <= now) {
          this.stringEntries.delete(k);
        }
      }
      while (this.stringEntries.size >= this.maxEntries) {
        const oldest = this.stringEntries.keys().next().value;
        if (oldest === undefined) break;
        this.stringEntries.delete(oldest);
      }
    }
    this.stringEntries.set(resolved, { value, expiredTime });
    return true;
  }

  get size(): number {
    return this.stringEntries.size;
  }
}

export interface ReplyExportMeta {
  chatId?: string;
  ownerOpenId?: string;
  scopeKind?: ConversationScope["kind"];
}

export interface ReplyExportRecord extends ReplyExportMeta {
  text: string;
}

/**
 * 回复原文有界 LRU 缓存：仅供飞书卡片底部「导出 Markdown 文件」图标按需上传，
 * 同时约束条数、总字节数与 TTL，防止长运行进程内存膨胀。
 */
export class BoundedReplyExportCache {
  private readonly entries = new Map<string, { text: string; bytes: number; expiresAt: number; meta?: ReplyExportMeta }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = MAX_EXPORT_REPLY_ENTRIES,
    private readonly maxTotalBytes = MAX_EXPORT_REPLY_TOTAL_BYTES,
    private readonly maxItemBytes = MAX_EXPORT_REPLY_ITEM_BYTES,
    private readonly ttlMs = EXPORT_REPLY_TTL_MS,
  ) {}

  set(messageId: string, text: string, nowOrMeta?: number | ReplyExportMeta, nowArg?: number): void {
    const meta = typeof nowOrMeta === "object" ? nowOrMeta : undefined;
    const now = typeof nowOrMeta === "number" ? nowOrMeta : (nowArg ?? Date.now());
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes === 0 || bytes > this.maxItemBytes || bytes > this.maxTotalBytes) return;
    this.delete(messageId);
    this.pruneExpired(now);
    while (this.entries.size >= this.maxEntries || this.totalBytes + bytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
    this.entries.set(messageId, { text, bytes, expiresAt: now + this.ttlMs, ...(meta ? { meta } : {}) });
    this.totalBytes += bytes;
  }

  getEntry(messageId: string, now = Date.now()): ReplyExportRecord | undefined {
    const entry = this.entries.get(messageId);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.delete(messageId);
      return undefined;
    }
    // 刷新 LRU 顺序
    this.entries.delete(messageId);
    this.entries.set(messageId, entry);
    return { text: entry.text, ...entry.meta };
  }

  get(messageId: string, now = Date.now()): string | undefined {
    return this.getEntry(messageId, now)?.text;
  }

  private delete(messageId: string): void {
    const existing = this.entries.get(messageId);
    if (!existing) return;
    this.entries.delete(messageId);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

function imageMimeType(data: Buffer): string | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

function mimeFromFileName(name: string): string {
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === name.length - 1) return "application/octet-stream";
  const extension = name.slice(dotIndex + 1).toLowerCase();
  const types: Record<string, string> = {
    txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv",
    pdf: "application/pdf", html: "text/html", xml: "application/xml", yaml: "application/yaml",
    yml: "application/yaml", js: "text/javascript", ts: "text/typescript", py: "text/x-python",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    zip: "application/zip",
  };
  return types[extension] || "application/octet-stream";
}

/** 以字节上限增量读取飞书 im.v1.messageResource.get 响应，防止超大附件 OOM 并支持中途取消。 */
async function readBoundedFeishuResource(
  raw: unknown,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    if (raw && typeof raw === "object" && typeof (raw as { getReadableStream?: unknown }).getReadableStream === "function") {
      try {
        const stream = (raw as { getReadableStream: () => NodeJS.ReadableStream & { destroy?: () => void } }).getReadableStream();
        stream.destroy?.();
      } catch {
        // ignore
      }
    }
    throw new Error("操作已取消。");
  }
  if (Buffer.isBuffer(raw)) {
    if (raw.length > maxBytes) throw new Error(`附件 ${label} 超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 限制。`);
    return raw;
  }
  if (raw instanceof Uint8Array) {
    if (raw.byteLength > maxBytes) throw new Error(`附件 ${label} 超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 限制。`);
    return Buffer.from(raw);
  }
  if (raw && typeof raw === "object") {
    const obj = raw as {
      getReadableStream?: () => NodeJS.ReadableStream & { destroy?: (err?: Error) => void };
      data?: unknown;
    };
    if (typeof obj.getReadableStream === "function") {
      const stream = obj.getReadableStream();
      return new Promise<Buffer>((resolveBuf, rejectBuf) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        const finish = (err?: Error, buf?: Buffer) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          if (err) {
            stream.destroy?.();
            rejectBuf(err);
          } else {
            resolveBuf(buf!);
          }
        };
        const onAbort = () => finish(new Error("操作已取消。"));
        signal?.addEventListener("abort", onAbort, { once: true });
        stream.on("data", (chunk: Buffer | Uint8Array | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            finish(new Error(`附件 ${label} 超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 限制。`));
            return;
          }
          chunks.push(buf);
        });
        stream.on("end", () => finish(undefined, Buffer.concat(chunks, total)));
        stream.on("error", (err: Error) => finish(err));
      });
    }
    if (Buffer.isBuffer(obj.data) || obj.data instanceof Uint8Array) {
      const buf = Buffer.isBuffer(obj.data) ? obj.data : Buffer.from(obj.data);
      if (buf.length > maxBytes) throw new Error(`附件 ${label} 超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 限制。`);
      return buf;
    }
  }
  throw new Error(`下载附件 ${label} 返回了无法解析的响应格式。`);
}

const NON_RETRYABLE_FEISHU_CODES = new Set([
  230001, // 请求参数错误
  230006, // 机器人能力未启用
  230011, // 消息已撤回
  230025, // 消息体超 30 KB 上限
  230031, // 超出 14 天可编辑窗口
  230072, // 超出单条消息编辑次数/状态限制
  230099, // 卡片 JSON 校验/渲染失败
]);

const CARD_FALLBACK_FEISHU_CODES = new Set([230001, 230002, 230025, 230099]);

export class FeishuPatchError extends Error {
  readonly feishuCode?: number;
  readonly retryable: boolean;

  constructor(message: string, feishuCode: number | undefined, retryable: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "FeishuPatchError";
    this.feishuCode = feishuCode;
    this.retryable = retryable;
  }
}

export interface FeishuErrorInfo {
  code?: number;
  stringCode?: string;
  status?: number;
  message: string;
}

export function extractFeishuErrorInfo(error: unknown): FeishuErrorInfo {
  if (error instanceof FeishuPatchError) {
    return { code: error.feishuCode, message: error.message };
  }
  if (error && typeof error === "object") {
    const record = error as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
      cause?: unknown;
      response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } };
    };
    const causeInfo = record.cause && record.cause !== error ? extractFeishuErrorInfo(record.cause) : undefined;
    const responseCode = typeof record.response?.data?.code === "number" ? record.response.data.code : undefined;
    const directCode = typeof record.code === "number" ? record.code : undefined;
    const stringCode = typeof record.code === "string" ? record.code : causeInfo?.stringCode;
    const status = typeof record.response?.status === "number"
      ? record.response.status
      : (typeof record.status === "number" ? record.status : causeInfo?.status);
    const responseMsg = typeof record.response?.data?.msg === "string" ? record.response.data.msg : undefined;
    const baseMsg = typeof record.message === "string" ? record.message : String(error);
    return {
      code: responseCode ?? directCode ?? causeInfo?.code,
      stringCode,
      status,
      message: responseMsg ? `${baseMsg} (${responseMsg})` : baseMsg,
    };
  }
  return { message: String(error) };
}

export function isRetryableFeishuPatchError(info: FeishuErrorInfo): boolean {
  if (info.code !== undefined) {
    if (NON_RETRYABLE_FEISHU_CODES.has(info.code)) return false;
    if (info.code === 230020) return true; // 单条消息更新频控 (5 QPS)
  }
  if (info.status !== undefined) {
    if (info.status === 429 || info.status >= 500) return true;
    if (info.status >= 400 && info.status < 500) return false;
  }
  const lower = info.message.toLowerCase();
  return /429|rate.?limit|230020|econn(?:reset|refused|aborted)|etimedout|eai_again|enotfound|socket|timeout|timed out|fetch failed|network/.test(lower);
}

function isCardPayloadRejection(info: FeishuErrorInfo): boolean {
  if (info.code !== undefined && CARD_FALLBACK_FEISHU_CODES.has(info.code)) return true;
  if (info.stringCode === "format_error" || info.stringCode === "format") return true;
  if (info.status === 400) return true;
  return /message_id missing|230099|230025|230002|card content/i.test(info.message);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export interface FeishuCardPatchTransport {
  patchRaw?: (messageId: string, content: string) => Promise<{ code?: number; msg?: string } | void>;
  updateCardFallback?: (messageId: string, card: object) => Promise<void>;
}

/**
 * 可靠更新飞书卡片：
 * 1. 直接校验 im.v1.message.patch 响应的业务 code !== 0，杜绝 SDK 静默吞掉 230025/230099/230020；
 * 2. 仅对频控/5xx/网络瞬断做短退避重试，对超长或 Schema 错误立即暴露给调用方降级。
 */
export async function patchFeishuCard(
  transport: FeishuCardPatchTransport,
  messageId: string,
  card: object,
  options?: { retries?: number; isClosed?: () => boolean; retryBaseDelayMs?: number },
): Promise<void> {
  const content = JSON.stringify(card);
  const bytes = Buffer.byteLength(content, "utf8");
  const maxAttempts = 1 + Math.max(0, options?.retries ?? 0);
  const baseDelayMs = options?.retryBaseDelayMs ?? 400;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      if (transport.patchRaw) {
        const res = await transport.patchRaw(messageId, content);
        if (res && typeof res === "object" && typeof res.code === "number" && res.code !== 0) {
          const msg = typeof res.msg === "string" && res.msg ? res.msg : "unknown error";
          throw new FeishuPatchError(
            `飞书卡片更新被拒 (code=${res.code}, bytes=${bytes}): ${msg}`,
            res.code,
            isRetryableFeishuPatchError({ code: res.code, message: msg }),
          );
        }
      } else if (transport.updateCardFallback) {
        await transport.updateCardFallback(messageId, card);
      } else {
        throw new Error("未配置飞书卡片更新通道。");
      }
      return;
    } catch (error) {
      const info = extractFeishuErrorInfo(error);
      const retryable = error instanceof FeishuPatchError
        ? error.retryable
        : isRetryableFeishuPatchError(info);
      if (!retryable || attempt + 1 >= maxAttempts || options?.isClosed?.()) {
        if (error instanceof FeishuPatchError) throw error;
        const codeTag = info.code !== undefined ? `code=${info.code}, ` : (info.status !== undefined ? `http=${info.status}, ` : "");
        throw new FeishuPatchError(
          `飞书卡片更新失败 (${codeTag}bytes=${bytes}): ${info.message}`,
          info.code,
          retryable,
          { cause: error },
        );
      }
      await sleepMs(baseDelayMs * (attempt + 1));
    }
  }
}

interface ProgressUpdater {
  push(progress: OutgoingProgress): Promise<void>;
  flush(): Promise<void>;
}

interface SubmittedAuthCard {
  messageId: string;
  kind: "secret" | "input";
  request: SecretInputRequest | RequestInputRequest;
}

interface PendingAuthInput {
  operatorOpenId: string;
  messageId: string;
  kind: "secret" | "input";
  request: SecretInputRequest | RequestInputRequest;
  revision: number;
  resolve(value: string): void;
  reject(error: Error): void;
  onSubmitted?: (card: SubmittedAuthCard) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RememberedCard {
  scope: ConversationScope;
  ownerOpenId?: string;
  multiFormAction?: string;
  lastMessage?: OutgoingMessage;
  lastElapsedMs?: number;
  revision: number;
  expiresAt: number;
}

const VALID_INTERACTION_ACTION = /^[a-z][a-z0-9._-]{1,63}$/;
const CONTINUE_CHAT_FREEZE_TIP = "对话已继续，如需操作请重新发送命令";

function parseFormValue(rawFormValue: unknown): Record<string, unknown> | undefined {
  if (rawFormValue && typeof rawFormValue === "object" && !Array.isArray(rawFormValue)) {
    return rawFormValue as Record<string, unknown>;
  }
  if (typeof rawFormValue === "string" && rawFormValue.length <= 16_384) {
    try {
      const parsed = JSON.parse(rawFormValue) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function activeCardKey(scope: ConversationScope, ownerOpenId: string): string {
  return `${scope.kind}:${scope.id}:${ownerOpenId}`;
}

export class FeishuAdapter implements PlatformAdapter {
  readonly platform = "feishu";
  readonly capabilities: PlatformCapabilities = {
    secretInput: true,
    requestInput: ["select", "text", "manual_code"],
    reply: true,
    update: true,
    richMessage: true,
    interactions: ["picker", "multi_picker", "confirmation", "actions", "toggles", "item_list"],
    streaming: true,
    files: { receive: true, send: true },
    images: { receive: true, send: true },
  };
  private readonly channel: ReturnType<typeof lark.createLarkChannel>;
  private readonly pendingAuthInputs = new Map<string, PendingAuthInput>();
  private readonly authSessionGenerations = new Map<string, number>();
  private readonly messageScopes = new Map<string, RememberedCard>();
  private readonly activeInteractiveCards = new Map<string, { messageId: string; message: OutgoingMessage; elapsedMs?: number; expiresAt: number }>();
  private readonly inflightCards = new Map<string, AbortController>();
  private readonly replyExports = new BoundedReplyExportCache();
  private readonly exportingReplies = new Set<string>();

  constructor(private readonly options: FeishuAdapterOptions) {
    this.channel = lark.createLarkChannel({
      appId: options.appId,
      appSecret: options.appSecret,
      transport: "websocket",
      domain: options.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      source: "di-assistant",
      cache: new BoundedLarkCache(),
      safety: {
        dedup: { ttl: 10 * 60 * 1000, maxEntries: 10_000 },
        // 核心层已经按用户串行；关闭渠道锁，避免快速连续消息被静默丢弃
        chatQueue: { enabled: false },
      },
      policy: {
        dmMode: "open",
        requireMention: options.groupMode === "mention",
        respondToMentionAll: false,
      },
      outbound: {
        retry: { maxAttempts: 3, baseDelayMs: 500 },
      },
      loggerLevel: lark.LoggerLevel.info,
      // LarkChannel 的标准 CardActionEvent 未暴露 form_value；仅在 Adapter 内解析 raw，绝不记录。
      includeRawEvent: true,
    });
  }

  private get logTag(): string {
    return `[feishu:${this.options.instanceId}]`;
  }

  private closed = false;

  async initialize(handler: PlatformMessageHandler): Promise<void> {
    this.channel.on("message", (message) => {
      if (this.closed) return;
      // 立即归还事件控制权；耗时的模型调用在核心用户队列中运行
      void this.onMessage(message, handler).catch((error) => {
        console.error(`${this.logTag} 处理消息失败:`, error);
      });
    });

    this.channel.on("cardAction", (event) => {
      if (this.closed) return;
      // 回调需在 3 秒内确认，因此异步处理并原地更新卡片
      void this.onCardAction(event, handler).catch((error) => {
        console.error(`${this.logTag} 处理卡片操作失败:`, error);
      });
    });

    this.channel.on("reconnecting", () => {
      console.warn(`${this.logTag} WebSocket 连接中断，正在重连…`);
    });
    this.channel.on("reconnected", () => {
      console.log(`${this.logTag} WebSocket 已重新连接`);
    });
    this.channel.on("error", (error) => {
      console.error(`${this.logTag} 渠道错误 (${error.code}):`, error.message);
    });

    await this.channel.connect();
    console.log(`${this.logTag} WebSocket 长连接已建立，开始监听消息与卡片回调`);
  }

  private replyOptions(message: NormalizedMessage): { replyTo: string; replyInThread?: boolean } {
    return feishuReplyOptions(message, this.options.replyInThread !== false);
  }

  private rememberScope(
    messageId: string,
    scope: ConversationScope,
    ownerOpenId?: string,
    rendered?: { message: OutgoingMessage; elapsedMs?: number },
  ): void {
    const now = Date.now();
    for (const [id, item] of this.messageScopes) if (item.expiresAt <= now) this.messageScopes.delete(id);
    while (this.messageScopes.size >= MAX_MESSAGE_SCOPES) {
      const oldest = this.messageScopes.keys().next().value as string | undefined;
      if (!oldest) break;
      this.messageScopes.delete(oldest);
    }
    const existing = this.messageScopes.get(messageId);
    const nextMessage = rendered ? rendered.message : existing?.lastMessage;
    const multiFormAction = rendered
      ? (rendered.message.interaction?.type === "multi_picker" ? rendered.message.interaction.action : undefined)
      : existing?.multiFormAction;
    this.messageScopes.set(messageId, {
      scope,
      ownerOpenId: ownerOpenId ?? existing?.ownerOpenId,
      multiFormAction,
      lastMessage: nextMessage,
      lastElapsedMs: rendered ? rendered.elapsedMs : existing?.lastElapsedMs,
      revision: existing?.revision ?? 0,
      expiresAt: now + 24 * 60 * 60 * 1000,
    });
  }

  private nextCardRevision(messageId: string): number {
    const entry = this.messageScopes.get(messageId);
    if (!entry) return 1;
    entry.revision += 1;
    return entry.revision;
  }

  private async patchCard(
    messageId: string,
    card: object,
    options?: { retries?: number },
  ): Promise<void> {
    const rawPatch = this.channel.rawClient?.im?.v1?.message?.patch;
    await patchFeishuCard(
      rawPatch
        ? {
            patchRaw: (id, content) =>
              rawPatch({
                path: { message_id: id },
                data: { content },
              }),
          }
        : {
            updateCardFallback: (id, nextCard) => this.channel.updateCard(id, nextCard),
          },
      messageId,
      card,
      { retries: options?.retries ?? 0, isClosed: () => this.closed },
    );
  }

  private async sendCardOrPlainFallback(
    chatId: string,
    part: OutgoingMessage,
    card: object,
    options?: { replyTo?: string; replyInThread?: boolean },
  ): Promise<{ messageId: string; usedCard: boolean }> {
    try {
      const sent = await this.channel.send(chatId, { card }, options);
      return { messageId: sent.messageId, usedCard: true };
    } catch (error) {
      const info = extractFeishuErrorInfo(error);
      if (!isCardPayloadRejection(info)) throw error;
      console.warn(`${this.logTag} 卡片发送被拒 (${info.code ?? info.status ?? "unknown"})，降级为纯文本消息:`, info.message);
      const plain = (part.fallbackText || part.text || part.title || "（无内容）").slice(0, 30_000);
      const sent = await this.channel.send(chatId, { text: plain }, options);
      return { messageId: sent.messageId, usedCard: false };
    }
  }

  /** 终稿更新失败并降级为新回复后，清理原流式占位卡片，避免残留「生成中 / 停止」僵尸态。 */
  private async finalizeZombieStreamingCard(messageId: string): Promise<void> {
    const cleanupCard = buildFeishuCard({
      text: "回复已完成，完整内容已在下方发送。",
      status: { state: "info", label: "已在下方发送" },
    });
    await this.patchCard(messageId, cleanupCard, { retries: 1 }).catch((error) => {
      console.warn(`${this.logTag} 清理旧流式卡片失败 message=${messageId}:`, error instanceof Error ? error.message : String(error));
    });
  }

  private async freezeActiveInteractiveCard(
    scope: ConversationScope,
    ownerOpenId?: string,
    excludeMessageId?: string,
    disabledTip = CONTINUE_CHAT_FREEZE_TIP,
  ): Promise<void> {
    if (!ownerOpenId) return;
    const key = activeCardKey(scope, ownerOpenId);
    const active = this.activeInteractiveCards.get(key);
    if (!active || active.messageId === excludeMessageId) return;
    this.activeInteractiveCards.delete(key);
    await this.patchCard(
      active.messageId,
      buildFeishuCard(active.message, active.elapsedMs, { disabled: true, disabledTip }),
    ).catch(() => undefined);
  }

  private async trackInteractiveCard(
    messageId: string,
    scope: ConversationScope,
    ownerOpenId: string | undefined,
    message: OutgoingMessage,
    elapsedMs?: number,
  ): Promise<void> {
    this.rememberScope(messageId, scope, ownerOpenId, { message, elapsedMs });
    if (!ownerOpenId) return;
    const now = Date.now();
    for (const [k, item] of this.activeInteractiveCards) {
      if (item.expiresAt <= now) this.activeInteractiveCards.delete(k);
    }
    const key = activeCardKey(scope, ownerOpenId);
    if (hasActiveInteractiveControls(message)) {
      await this.freezeActiveInteractiveCard(scope, ownerOpenId, messageId);
      this.activeInteractiveCards.delete(key);
      while (this.activeInteractiveCards.size >= MAX_ACTIVE_INTERACTIVE_CARDS) {
        const oldest = this.activeInteractiveCards.keys().next().value;
        if (oldest === undefined) break;
        this.activeInteractiveCards.delete(oldest);
      }
      this.activeInteractiveCards.set(key, {
        messageId,
        message,
        elapsedMs,
        expiresAt: now + ACTIVE_INTERACTIVE_CARD_TTL_MS,
      });
    } else if (this.activeInteractiveCards.get(key)?.messageId === messageId) {
      this.activeInteractiveCards.delete(key);
    }
  }

  private async freezeCardSnapshot(messageId: string, disabledTip: string): Promise<void> {
    const entry = this.messageScopes.get(messageId);
    if (!entry?.lastMessage || !hasActiveInteractiveControls(entry.lastMessage)) return;
    await this.patchCard(
      messageId,
      buildFeishuCard(entry.lastMessage, entry.lastElapsedMs, { disabled: true, disabledTip }),
    ).catch(() => undefined);
  }

  private async restoreCardSnapshot(messageId: string): Promise<void> {
    const entry = this.messageScopes.get(messageId);
    if (!entry?.lastMessage) return;
    const revision = this.nextCardRevision(messageId);
    await this.patchCard(
      messageId,
      buildFeishuCard(entry.lastMessage, entry.lastElapsedMs, { revision }),
    ).catch(() => undefined);
  }

  private buildFrozenAuthCard(card: SubmittedAuthCard, statusNote: string, submitLabel?: string): object {
    return card.kind === "secret"
      ? buildSecretInputCard(card.request as SecretInputRequest, {
          disabled: true,
          statusNote,
          submitLabel: submitLabel ?? "已保存",
        })
      : buildRequestInputCard(card.request as RequestInputRequest, {
          disabled: true,
          statusNote,
          submitLabel: submitLabel ?? "已提交",
        });
  }

  private async finalizeSubmittedAuthCards(cards: SubmittedAuthCard[], succeeded: boolean): Promise<void> {
    const statusNote = succeeded ? "已完成" : "已提交";
    for (const card of cards) {
      await this.patchCard(
        card.messageId,
        this.buildFrozenAuthCard(card, statusNote),
      ).catch(() => undefined);
    }
  }

  private async onMessage(message: NormalizedMessage, handler: PlatformMessageHandler): Promise<void> {
    if (!shouldHandleFeishuMessage(message, this.options.groupMode ?? "disabled")) return;
    const conversationScope = feishuConversationScope(message, this.options.instanceId, {
      replyInThread: this.options.replyInThread !== false,
    });
    const unsupportedResources = message.resources.filter(
      (resource) => resource.type !== "image" && resource.type !== "file",
    );
    if (unsupportedResources.length > 0) {
      await this.channel.send(
        message.chatId,
        {
          card: buildFeishuCard({
            title: "暂不支持此类附件",
            text: "目前支持图片和普通文件；音频、视频和贴纸将在后续版本开放。",
          }),
        },
        this.replyOptions(message),
      );
      return;
    }
    const mediaResources = message.resources.filter(
      (resource) => resource.type === "image" || resource.type === "file",
    );
    const text = extractFeishuMessageText(message);
    if (!text && mediaResources.length === 0) return;

    // 用户继续对话或发起新命令时，将同一会话里上一张活跃交互卡原位置灰锁定
    void this.freezeActiveInteractiveCard(conversationScope, message.senderId);

    const startedAt = Date.now();
    let cardMessageId: string | undefined;
    const inflightController = new AbortController();
    // 普通对话和耗时命令需要等待反馈；其余本地命令直接回复。
    const needsPending = shouldSendFeishuPendingCard(text, mediaResources.length > 0);
    if (needsPending) {
      try {
        const sent = await this.channel.send(
          message.chatId,
          { card: buildPendingCard(feishuPendingCardHint(text, mediaResources.length > 0)) },
          this.replyOptions(message),
        );
        cardMessageId = sent.messageId;
        this.rememberScope(sent.messageId, conversationScope, message.senderId);
        this.inflightCards.set(sent.messageId, inflightController);
      } catch (error) {
        console.error(`${this.logTag} 发送占位卡片失败，将在完成后直接回复:`, error);
      }
    }

    const progressUpdater = cardMessageId
      ? this.createProgressUpdater(cardMessageId, startedAt)
      : undefined;

    const submittedAuthCards: SubmittedAuthCard[] = [];
    const onSubmittedCard = (card: SubmittedAuthCard) => { submittedAuthCards.push(card); };
    let result!: OutgoingMessage;
    let failed = false;
    try {
      const incoming: IncomingMessage = mediaResources.length > 0
        ? {
            type: "attachment",
            platform: this.platform,
            channelInstanceId: this.options.instanceId,
            platformUserId: message.senderId,
            displayName: message.senderName,
            conversationScope,
            requireAccountInit: true,
            text: text || undefined,
            attachments: await this.downloadAttachments(message.messageId, mediaResources, inflightController.signal),
          }
        : {
            type: "text",
            platform: this.platform,
            channelInstanceId: this.options.instanceId,
            platformUserId: message.senderId,
            displayName: message.senderName,
            conversationScope,
            requireAccountInit: true,
            text,
          };
      result = await handler(incoming, {
        onProgress: progressUpdater ? (progress) => progressUpdater.push(progress) : undefined,
        requestSecret: message.chatType === "p2p" ? (request) => this.requestSecret(message, request, onSubmittedCard) : undefined,
        requestInput: message.chatType === "p2p" ? (request) => this.requestInput(message, request, onSubmittedCard) : undefined,
      });
    } catch (error) {
      failed = true;
      const errMsg = error instanceof Error ? error.message : String(error);
      result = inflightController.signal.aborted
        ? {
            title: "已中止",
            text: "已停止当前处理。",
            status: { state: "info", label: "已停止" },
          }
        : {
            title: "处理失败",
            text: errMsg,
            status: { state: "error", label: "处理失败" },
          };
    } finally {
      if (cardMessageId) this.inflightCards.delete(cardMessageId);
      if (submittedAuthCards.length > 0) {
        const authSucceeded =
          !failed &&
          result?.status?.state !== "error" &&
          result?.title !== "命令执行失败";
        await this.finalizeSubmittedAuthCards(submittedAuthCards, authSucceeded);
      }
    }

    await progressUpdater?.flush();
    try {
      await this.sendOutgoingAttachments(message.chatId, result, this.replyOptions(message));
    } catch (error) {
      result = {
        title: "文件发送失败",
        text: error instanceof Error ? error.message : String(error),
      };
    }
    const totalElapsed = Date.now() - startedAt;
    const elapsedFor = (part: OutgoingMessage): number | undefined => {
      if (!part.status) return undefined;
      if (needsPending || part.status.state === "processing" || Boolean(part.status.fields?.length)) {
        return totalElapsed;
      }
      return undefined;
    };
    const exportableReply = shouldOfferExportReplyButton(result);
    const parts = splitOutgoingMessage(result, elapsedFor(result));
    const cards = parts.map((part, index) =>
      buildFeishuCard(
        part,
        elapsedFor(part),
        exportableReply && index === parts.length - 1 ? { showExportReplyButton: true } : undefined,
      ),
    );
    let startIndex = 0;
    let fellBackFromStreamingCard = false;
    let lastCardMessageId: string | undefined;
    if (cardMessageId) {
      try {
        await this.patchCard(cardMessageId, cards[0]!, { retries: 2 });
        await this.trackInteractiveCard(cardMessageId, conversationScope, message.senderId, parts[0]!, elapsedFor(parts[0]!));
        if (parts.length === 1) lastCardMessageId = cardMessageId;
        startIndex = 1;
      } catch (error) {
        fellBackFromStreamingCard = true;
        console.error(`${this.logTag} 更新回复卡片失败 message=${cardMessageId}，降级为新回复:`, error);
      }
    }
    for (let index = startIndex; index < cards.length; index++) {
      const part = parts[index]!;
      const sent = await this.sendCardOrPlainFallback(message.chatId, part, cards[index]!, this.replyOptions(message));
      if (sent.usedCard) {
        await this.trackInteractiveCard(sent.messageId, conversationScope, message.senderId, part, elapsedFor(part));
        if (index === cards.length - 1) lastCardMessageId = sent.messageId;
      }
    }
    if (exportableReply && lastCardMessageId) {
      this.replyExports.set(lastCardMessageId, result.text, {
        chatId: message.chatId,
        ownerOpenId: message.senderId,
        scopeKind: conversationScope.kind,
      });
    }
    if (fellBackFromStreamingCard && cardMessageId) {
      await this.finalizeZombieStreamingCard(cardMessageId);
    }
  }

  private async bumpExportCardRevision(messageId: string): Promise<void> {
    const entry = this.messageScopes.get(messageId);
    if (!entry?.lastMessage) return;
    const revision = this.nextCardRevision(messageId);
    await this.patchCard(
      messageId,
      buildFeishuCard(entry.lastMessage, entry.lastElapsedMs, {
        revision,
        showExportReplyButton: true,
      }),
    ).catch(() => undefined);
  }

  private async handleExportReplyAction(event: CardActionEvent): Promise<void> {
    const record = this.replyExports.getEntry(event.messageId);
    if (!record) {
      await this.channel.send(
        event.chatId,
        {
          card: buildFeishuCard({
            title: "原文缓存已过期",
            text: "服务已重启或该回复已超过缓存期限；如需导出对话记录，请发送 `/export`。",
          }),
        },
        { replyTo: event.messageId },
      ).catch(() => undefined);
      return;
    }
    if (record.chatId && record.chatId !== event.chatId) {
      return;
    }
    const scopeEntry = this.messageScopes.get(event.messageId);
    const scopeKind = record.scopeKind ?? scopeEntry?.scope.kind;
    const ownerOpenId = record.ownerOpenId ?? scopeEntry?.ownerOpenId;
    if (scopeKind && scopeKind !== "direct" && ownerOpenId && event.operator.openId !== ownerOpenId) {
      await this.channel.send(
        event.chatId,
        {
          card: buildFeishuCard({
            title: "仅限原发起人操作",
            text: "该回复归属原发起人，仅原发起人可导出为文件。",
          }),
        },
        { replyTo: event.messageId },
      ).catch(() => undefined);
      await this.bumpExportCardRevision(event.messageId);
      return;
    }
    if (this.exportingReplies.has(event.messageId)) {
      return;
    }
    this.exportingReplies.add(event.messageId);
    const fileName = deriveMarkdownExportFileName(record.text);
    try {
      await this.channel.send(
        event.chatId,
        { file: { source: Buffer.from(record.text, "utf8"), fileName } },
        { replyTo: event.messageId },
      );
    } catch (error) {
      console.error(`${this.logTag} 导出回复 Markdown 文件失败 message=${event.messageId}:`, error);
      await this.channel.send(
        event.chatId,
        {
          card: buildFeishuCard({
            title: "文件发送失败",
            text: error instanceof Error ? error.message : String(error),
            status: { state: "error", label: "导出失败" },
          }),
        },
        { replyTo: event.messageId },
      ).catch(() => undefined);
    } finally {
      this.exportingReplies.delete(event.messageId);
      // 刷新卡片 revision，避免失败重试或再次导出命中 SDK 10 分钟去重缓存
      await this.bumpExportCardRevision(event.messageId);
    }
  }

  private async onCardAction(event: CardActionEvent, handler: PlatformMessageHandler): Promise<void> {
    if (this.handleSecretCardAction(event)) return;

    const actionPayload =
      event.action.value && typeof event.action.value === "object"
        ? (event.action.value as Record<string, unknown>)
        : undefined;
    if (actionPayload?.action === FEISHU_EXPORT_REPLY_ACTION) {
      await this.handleExportReplyAction(event);
      return;
    }

    const rawEntry = this.messageScopes.get(event.messageId);
    const scopeEntry = rawEntry && rawEntry.expiresAt > Date.now() ? rawEntry : undefined;
    if (!scopeEntry) {
      if (rawEntry) this.messageScopes.delete(event.messageId);
      // 不覆盖原卡片内容（避免把已完成的对话回复冲掉），改为在原卡片下轻提示
      await this.channel.send(
        event.chatId,
        {
          card: buildFeishuCard({
            title: "操作已过期",
            text: "服务已重启或该卡片超过有效期，请重新发送对应命令。",
          }),
        },
        { replyTo: event.messageId },
      ).catch(() => undefined);
      return;
    }
    const { scope: conversationScope, ownerOpenId } = scopeEntry;
    if (conversationScope.kind !== "direct" && ownerOpenId && event.operator.openId !== ownerOpenId) {
      await this.channel.send(
        event.chatId,
        {
          card: buildFeishuCard({
            title: "仅限原发起人操作",
            text: "该交互卡片归属原发起人，不会修改原卡片；如需调整你自己的设置，请自行发送对应命令。",
          }),
        },
        { replyTo: event.messageId },
      ).catch(() => undefined);
      return;
    }

    const rawAction = (event.raw as { action?: { checked?: unknown; form_value?: unknown; option?: unknown } } | undefined)?.action;
    const value =
      event.action.value && typeof event.action.value === "object"
        ? (event.action.value as Record<string, unknown>)
        : {};
    const form = parseFormValue(rawAction?.form_value);

    const checkerOn =
      typeof value.on === "string"
        ? value.on
        : typeof value.checkedValue === "string"
          ? value.checkedValue
          : undefined;
    const checkerOff =
      typeof value.off === "string"
        ? value.off
        : typeof value.uncheckedValue === "string"
          ? value.uncheckedValue
          : undefined;
    const checkerNext =
      typeof value.next === "string"
        ? value.next
        : typeof value.nextValue === "string"
          ? value.nextValue
          : undefined;

    let action: string | undefined;
    let interactionValue: string | undefined;
    if (form && form.di_multi_values !== undefined && scopeEntry.multiFormAction) {
      action = scopeEntry.multiFormAction;
      const rawSelected = form.di_multi_values;
      const selected = Array.isArray(rawSelected)
        ? rawSelected.map((item) => String(item))
        : typeof rawSelected === "string" && rawSelected
          ? [rawSelected]
          : [];
      interactionValue = JSON.stringify(selected);
    } else if (checkerOn !== undefined && checkerOff !== undefined) {
      action = typeof value.action === "string" ? value.action : event.action.name;
      const checked = typeof rawAction?.checked === "boolean" ? rawAction.checked : undefined;
      interactionValue = checked !== undefined
        ? (checked ? checkerOn : checkerOff)
        : checkerNext;
    } else {
      action = typeof value.action === "string" ? value.action : event.action.name;
      interactionValue =
        event.action.option ??
        (typeof rawAction?.option === "string" ? rawAction.option : undefined) ??
        (typeof value.value === "string" ? value.value : undefined) ??
        (typeof value.token === "string" ? value.token : undefined);
    }
    if (!action || !VALID_INTERACTION_ACTION.test(action) || interactionValue === undefined) return;

    // 渠道级保护：点击「停止」绝不覆写已完成回复卡，且仅对当前仍在途卡片放行（避免旧卡片误停新一轮对话）
    if (action === "chat.abort") {
      const inflight = this.inflightCards.get(event.messageId);
      if (!inflight) return;
      inflight.abort();
      await handler({
        type: "interaction",
        platform: this.platform,
        channelInstanceId: this.options.instanceId,
        platformUserId: event.operator.openId,
        displayName: event.operator.name,
        conversationScope,
        action,
        value: interactionValue,
      }, {}).catch(() => undefined);
      return;
    }

    const startedAt = Date.now();
    const isDirectChat = conversationScope.kind === "direct";
    const isAuthFlow = action === "provider.auth.select" || action === "provider.save";
    let authProgressMessageId: string | undefined;
    let authProgressUpdater: ProgressUpdater | undefined;
    let authProgressCreating: Promise<void> | undefined;
    let authProgressFlushed = false;
    let parentFrozenForAuth = false;
    let parentFreezePromise: Promise<void> | undefined;
    const freezeParentForAuth = async () => {
      if (!parentFreezePromise) {
        parentFrozenForAuth = true;
        parentFreezePromise = this.freezeCardSnapshot(event.messageId, "正在完成认证流程…");
      }
      await parentFreezePromise;
    };
    const progressUpdater = isAuthFlow
      ? {
          push: async (progress: OutgoingProgress) => {
            if (authProgressFlushed) return;
            await freezeParentForAuth();
            if (authProgressFlushed) return;
            if (!authProgressMessageId) {
              if (!authProgressCreating) {
                authProgressCreating = (async () => {
                  const sent = await this.channel.send(
                    event.chatId,
                    { card: buildFeishuCard(progress, Date.now() - startedAt) },
                    { replyTo: event.messageId },
                  );
                  authProgressMessageId = sent.messageId;
                  authProgressUpdater = this.createProgressUpdater(sent.messageId, startedAt);
                })();
                await authProgressCreating;
                return;
              }
              await authProgressCreating;
            }
            if (authProgressFlushed) return;
            await authProgressUpdater?.push(progress);
          },
          flush: async () => {
            authProgressFlushed = true;
            await parentFreezePromise?.catch(() => undefined);
            await authProgressCreating?.catch(() => undefined);
            await authProgressUpdater?.flush();
          },
        }
      : this.createProgressUpdater(event.messageId, startedAt);

    const submittedAuthCards: SubmittedAuthCard[] = [];
    const onSubmittedCard = (card: SubmittedAuthCard) => { submittedAuthCards.push(card); };
    let result: OutgoingMessage;
    let authCancelled = false;
    let failed = false;
    try {
      result = await handler({
        type: "interaction",
        platform: this.platform,
        channelInstanceId: this.options.instanceId,
        platformUserId: event.operator.openId,
        displayName: event.operator.name,
        conversationScope,
        requireAccountInit: true,
        action,
        value: interactionValue,
      }, {
        onProgress: (progress) => progressUpdater.push(progress),
        requestSecret: isDirectChat
          ? async (request) => {
              await freezeParentForAuth();
              return this.requestSecretFromCardAction(event, request, onSubmittedCard);
            }
          : undefined,
        requestInput: isDirectChat
          ? async (request) => {
              await freezeParentForAuth();
              return this.requestInputFromCardAction(event, request, onSubmittedCard);
            }
          : undefined,
      });
      if (result.status?.state === "error") {
        failed = true;
      } else if (parentFrozenForAuth && result.status?.state === "info" && result.title === "已取消认证") {
        failed = true;
        authCancelled = true;
      }
    } catch (error) {
      failed = true;
      const errMsg = error instanceof Error ? error.message : String(error);
      if (parentFrozenForAuth && /已取消认证/.test(errMsg)) {
        authCancelled = true;
      }
      result = {
        title: "命令执行失败",
        text: errMsg,
      };
    } finally {
      if (submittedAuthCards.length > 0) {
        await this.finalizeSubmittedAuthCards(submittedAuthCards, !failed);
      }
    }

    await progressUpdater.flush();
    if (result.suppressUpdate) {
      return;
    }

    // 若从列表卡打开的认证表单被取消，恢复原列表卡（provider.save 草稿已消费则保持锁定），并收尾 OAuth 进度卡
    if (authCancelled) {
      if (action === "provider.save") {
        await this.freezeCardSnapshot(event.messageId, "供应商配置已保存");
        const owner = ownerOpenId ?? event.operator.openId;
        const activeKey = activeCardKey(conversationScope, owner);
        if (this.activeInteractiveCards.get(activeKey)?.messageId === event.messageId) {
          this.activeInteractiveCards.delete(activeKey);
        }
      } else {
        await this.restoreCardSnapshot(event.messageId);
      }
      if (authProgressMessageId) {
        await this.patchCard(
          authProgressMessageId,
          buildFeishuCard({ title: "已取消认证", text: "已取消本次认证流程。", status: { state: "info", label: "已取消" } }),
        ).catch(() => undefined);
      }
      return;
    }

    try {
      await this.sendOutgoingAttachments(event.chatId, result, { replyTo: event.messageId });
    } catch (error) {
      result = {
        title: "文件发送失败",
        text: error instanceof Error ? error.message : String(error),
      };
    }

    const totalElapsed = Date.now() - startedAt;
    const elapsedFor = (part: OutgoingMessage): number | undefined =>
      part.status && (part.status.state === "processing" || Boolean(part.status.fields?.length))
        ? totalElapsed
        : undefined;
    const parts = splitOutgoingMessage(result, elapsedFor(result));

    // 若本次交互冻结了父卡片以发起认证子流：保持父卡片原位置灰留档，把结果发在认证子流中；失败时非消费型卡恢复方便重试
    if (parentFrozenForAuth) {
      const cards = parts.map((part) => buildFeishuCard(part, elapsedFor(part)));
      if (failed && action !== "provider.save") {
        await this.restoreCardSnapshot(event.messageId);
      } else {
        if (action === "provider.save") {
          await this.freezeCardSnapshot(event.messageId, "供应商配置已保存");
        }
        const owner = ownerOpenId ?? event.operator.openId;
        const activeKey = activeCardKey(conversationScope, owner);
        if (this.activeInteractiveCards.get(activeKey)?.messageId === event.messageId) {
          this.activeInteractiveCards.delete(activeKey);
        }
      }
      let startIndex = 0;
      let fellBackFromAuthProgress = false;
      if (authProgressMessageId) {
        try {
          await this.patchCard(authProgressMessageId, cards[0]!, { retries: 2 });
          await this.trackInteractiveCard(authProgressMessageId, conversationScope, ownerOpenId ?? event.operator.openId, parts[0]!, elapsedFor(parts[0]!));
          startIndex = 1;
        } catch (error) {
          fellBackFromAuthProgress = true;
          console.error(`${this.logTag} 更新认证进度卡片失败 message=${authProgressMessageId}，降级为新回复:`, error);
        }
      }
      for (let index = startIndex; index < cards.length; index++) {
        const part = parts[index]!;
        const sent = await this.sendCardOrPlainFallback(event.chatId, part, cards[index]!, { replyTo: event.messageId });
        if (sent.usedCard) {
          await this.trackInteractiveCard(sent.messageId, conversationScope, ownerOpenId ?? event.operator.openId, part, elapsedFor(part));
        }
      }
      if (fellBackFromAuthProgress && authProgressMessageId) {
        await this.finalizeZombieStreamingCard(authProgressMessageId);
      }
      return;
    }

    const updatedRevision = this.nextCardRevision(event.messageId);
    const cards = parts.map((part, index) =>
      buildFeishuCard(part, elapsedFor(part), index === 0 ? { revision: updatedRevision } : undefined),
    );
    let startIndex = 0;
    try {
      await this.patchCard(event.messageId, cards[0]!, { retries: 2 });
      await this.trackInteractiveCard(event.messageId, conversationScope, ownerOpenId ?? event.operator.openId, parts[0]!, elapsedFor(parts[0]!));
      startIndex = 1;
    } catch (error) {
      console.error(`${this.logTag} 更新交互卡片失败 message=${event.messageId}，降级为新回复:`, error);
    }
    for (let index = startIndex; index < cards.length; index++) {
      const part = parts[index]!;
      const sent = await this.sendCardOrPlainFallback(event.chatId, part, cards[index]!, { replyTo: event.messageId });
      if (sent.usedCard) {
        await this.trackInteractiveCard(sent.messageId, conversationScope, ownerOpenId ?? event.operator.openId, part, elapsedFor(part));
      }
    }
  }

  private requestSecret(
    message: NormalizedMessage,
    request: SecretInputRequest,
    onSubmitted?: (card: SubmittedAuthCard) => void,
  ): Promise<string> {
    if (message.chatType !== "p2p") return Promise.reject(new Error("秘密输入只允许在机器人单聊中进行。"));
    return this.openAuthInput(message.chatId, message.senderId, "secret", request, message.messageId, buildSecretInputCard(request), onSubmitted);
  }

  private requestSecretFromCardAction(
    event: CardActionEvent,
    request: SecretInputRequest,
    onSubmitted?: (card: SubmittedAuthCard) => void,
  ): Promise<string> {
    return this.openAuthInput(event.chatId, event.operator.openId, "secret", request, event.messageId, buildSecretInputCard(request), onSubmitted);
  }

  private requestInput(
    message: NormalizedMessage,
    request: RequestInputRequest,
    onSubmitted?: (card: SubmittedAuthCard) => void,
  ): Promise<string> {
    if (message.chatType !== "p2p") return Promise.reject(new Error("认证输入只允许在机器人单聊中进行。"));
    return this.openAuthInput(message.chatId, message.senderId, "input", request, message.messageId, buildRequestInputCard(request), onSubmitted);
  }

  private requestInputFromCardAction(
    event: CardActionEvent,
    request: RequestInputRequest,
    onSubmitted?: (card: SubmittedAuthCard) => void,
  ): Promise<string> {
    return this.openAuthInput(event.chatId, event.operator.openId, "input", request, event.messageId, buildRequestInputCard(request), onSubmitted);
  }

  private async openAuthInput(
    chatId: string,
    operatorOpenId: string,
    kind: "secret" | "input",
    request: SecretInputRequest | RequestInputRequest,
    replyTo: string,
    card: object,
    onSubmitted?: (card: SubmittedAuthCard) => void,
  ): Promise<string> {
    const generation = (this.authSessionGenerations.get(operatorOpenId) ?? 0) + 1;
    this.authSessionGenerations.set(operatorOpenId, generation);

    const current = this.pendingAuthInputs.get(operatorOpenId);
    if (current) {
      this.pendingAuthInputs.delete(operatorOpenId);
      clearTimeout(current.timer);
      current.reject(new Error("认证流程已被新的输入请求替换。"));
      void this.patchCard(
        current.messageId,
        this.buildFrozenAuthCard({ messageId: current.messageId, kind: current.kind, request: current.request }, "已替换"),
      ).catch(() => undefined);
    }

    const sent = await this.channel.send(chatId, { card }, { replyTo });
    // 若在等待 send 返回期间同一用户已发起新的认证输入，立即置灰本卡并拒绝，避免孤儿 Promise 永久挂起
    if (this.authSessionGenerations.get(operatorOpenId) !== generation) {
      void this.patchCard(
        sent.messageId,
        this.buildFrozenAuthCard({ messageId: sent.messageId, kind, request }, "已替换"),
      ).catch(() => undefined);
      throw new Error("认证流程已被新的输入请求替换。");
    }

    const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 10 * 60 * 1000, 30_000), 10 * 60 * 1000);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingAuthInputs.get(operatorOpenId);
        if (!pending || pending.messageId !== sent.messageId) return;
        this.pendingAuthInputs.delete(operatorOpenId);
        reject(new Error("认证输入已超时，请重新发起认证。"));
        void this.patchCard(
          sent.messageId,
          this.buildFrozenAuthCard({ messageId: sent.messageId, kind, request }, "已超时"),
        ).catch(() => undefined);
      }, timeoutMs);
      timer.unref?.();
      this.pendingAuthInputs.set(operatorOpenId, {
        operatorOpenId,
        messageId: sent.messageId,
        kind,
        request,
        revision: 0,
        resolve,
        reject,
        onSubmitted,
        timer,
      });
    });
  }

  private handleSecretCardAction(event: CardActionEvent): boolean {
    const pending = this.pendingAuthInputs.get(event.operator.openId);
    if (!pending || pending.messageId !== event.messageId) return false;

    const raw = event.raw as { action?: { form_value?: unknown; value?: unknown; option?: unknown } } | undefined;
    const actionValue = raw?.action?.value;
    const action = actionValue && typeof actionValue === "object"
      ? (actionValue as Record<string, unknown>).action
      : undefined;
    if (action === "auth.secret.cancel" || action === "auth.input.cancel") {
      this.pendingAuthInputs.delete(event.operator.openId);
      clearTimeout(pending.timer);
      pending.reject(new Error("已取消认证。"));
      const cancelledCard = pending.kind === "secret"
        ? buildSecretInputCard(pending.request as SecretInputRequest, { disabled: true, statusNote: "已取消", cancelLabel: "已取消" })
        : buildRequestInputCard(pending.request as RequestInputRequest, { disabled: true, statusNote: "已取消", cancelLabel: "已取消" });
      void this.patchCard(event.messageId, cancelledCard).catch(() => undefined);
      return true;
    }

    const form = parseFormValue(raw?.action?.form_value);
    const rawValue = pending.kind === "secret"
      ? (typeof form?.secret === "string" ? form.secret : undefined)
      : event.action.option ??
        (typeof raw?.action?.option === "string" ? raw.action.option : undefined) ??
        (typeof form?.auth_input === "string" ? form.auth_input : undefined);
    const value = rawValue?.trim();
    // 纯空白输入原地刷新卡片并递增按钮 revision，避免 LarkChannel 去重缓存吞掉后续合法提交
    if (!value) {
      pending.revision += 1;
      const retryCard = pending.kind === "secret"
        ? buildSecretInputCard(pending.request as SecretInputRequest, {
            revision: pending.revision,
            validationHint: "输入内容不能为空，请重新输入。",
          })
        : buildRequestInputCard(pending.request as RequestInputRequest, {
            revision: pending.revision,
            validationHint: "输入内容不能为空，请重新输入。",
          });
      void this.patchCard(event.messageId, retryCard).catch(() => undefined);
      return true;
    }

    this.pendingAuthInputs.delete(event.operator.openId);
    clearTimeout(pending.timer);
    const submitted: SubmittedAuthCard = { messageId: event.messageId, kind: pending.kind, request: pending.request };
    pending.onSubmitted?.(submitted);
    pending.resolve(value);
    void this.patchCard(
      event.messageId,
      this.buildFrozenAuthCard(submitted, "验证中…", "提交中"),
    ).catch(() => undefined);
    return true;
  }

  private async sendOutgoingAttachments(
    chatId: string,
    message: OutgoingMessage,
    options?: { replyTo?: string; replyInThread?: boolean },
  ): Promise<void> {
    const attachments = message.attachments ?? [];
    if (attachments.length > MAX_ATTACHMENTS) {
      throw new Error(`一次最多发送 ${MAX_ATTACHMENTS} 个附件。`);
    }
    // 两阶段：先完整校验并解码全部附件，全部通过后再逐个上传发送，避免部分发送后报错
    const decoded: Array<{ type: "image" | "file"; name: string; data: Buffer }> = [];
    let totalBytes = 0;
    for (const attachment of attachments) {
      if (attachment.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`文件 ${attachment.name} 超过 20 MiB 发送限制。`);
      }
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(attachment.data)) {
        throw new Error(`文件 ${attachment.name} 的 base64 数据无效。`);
      }
      const data = Buffer.from(attachment.data, "base64");
      if (data.length !== attachment.size) {
        throw new Error(`文件 ${attachment.name} 内容不完整。`);
      }
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new Error("本次发送的附件总大小超过 30 MiB 限制。");
      }
      // 飞书图片接口上限 10 MiB，超限时自动降级为文件附件发送（文件接口支持至 30 MiB）
      const sendType = attachment.type === "image" && data.length <= MAX_FEISHU_IMAGE_UPLOAD_BYTES
        ? "image"
        : "file";
      decoded.push({ type: sendType, name: attachment.name, data });
    }
    for (const item of decoded) {
      if (item.type === "image") {
        await this.channel.send(chatId, { image: { source: item.data } }, options);
      } else {
        await this.channel.send(
          chatId,
          { file: { source: item.data, fileName: item.name } },
          options,
        );
      }
    }
  }

  private async downloadAttachments(
    messageId: string,
    resources: NormalizedMessage["resources"],
    signal?: AbortSignal,
  ): Promise<IncomingAttachment[]> {
    if (resources.length > MAX_ATTACHMENTS) {
      throw new Error(`一次最多处理 ${MAX_ATTACHMENTS} 个附件。`);
    }

    const attachments: IncomingAttachment[] = [];
    let totalBytes = 0;
    for (const [index, resource] of resources.entries()) {
      if (resource.type !== "image" && resource.type !== "file") continue;
      if (signal?.aborted) throw new Error("操作已取消。");
      const label = resource.fileName ?? `${resource.type}-${index + 1}`;
      // 用户发送的消息附件必须通过 im.v1.messageResource.get 下载（im.v1.image.get/file.get 仅支持机器人自上传资源）
      const raw = await this.channel.rawClient.im.v1.messageResource.get({
        path: { message_id: messageId, file_key: resource.fileKey },
        params: { type: resource.type },
      });
      const data = await readBoundedFeishuResource(raw, MAX_ATTACHMENT_BYTES, label, signal);
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new Error("本条消息的附件总大小超过 30 MiB 限制。");
      }

      const mimeType = resource.type === "image"
        ? imageMimeType(data)
        : mimeFromFileName(resource.fileName ?? "file");
      if (resource.type === "image" && !mimeType) {
        throw new Error("图片格式不受支持，目前支持 PNG、JPEG 和 WebP。");
      }
      const extension = mimeType === "image/png" ? ".png"
        : mimeType === "image/jpeg" ? ".jpg"
          : mimeType === "image/webp" ? ".webp" : "";
      const defaultName = resource.type === "image" ? `image-${index + 1}${extension}` : `file-${index + 1}`;
      attachments.push({
        type: resource.type,
        name: resource.fileName || defaultName,
        mimeType: mimeType ?? "application/octet-stream",
        size: data.length,
        data: data.toString("base64"),
      });
    }
    return attachments;
  }

  /**
   * 飞书流式更新器：串行节流刷新最新完整快照，并在长回复时自动放缓节拍降低 PATCH 频控风险。
   * 更新失败后停止中间更新并记录明确错误码；最终卡片仍由 onMessage 单独重试与兜底清理。
   */
  private createProgressUpdater(messageId: string, startedAt: number): ProgressUpdater {
    let latest: OutgoingProgress | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let updateTail = Promise.resolve();
    let lastUpdatedAt = 0;
    let updateCount = 0;
    let lastPayloadKey = "";
    let disabled = false;

    const currentIntervalMs = () =>
      updateCount >= 30
        ? STREAM_SLOW_INTERVAL_MS
        : updateCount >= 15
          ? STREAM_RELAXED_INTERVAL_MS
          : STREAM_UPDATE_INTERVAL_MS;

    const schedule = () => {
      if (timer || inFlight || disabled || !latest) return;
      const delay = Math.max(0, currentIntervalMs() - (Date.now() - lastUpdatedAt));
      timer = setTimeout(() => {
        timer = undefined;
        const progress = latest;
        latest = undefined;
        if (!progress || disabled) return;
        inFlight = true;
        updateTail = updateTail
          .then(async () => {
            if (disabled) return;
            const payloadKey = `${progress.text}\u0000${progress.status?.state ?? ""}\u0000${progress.status?.label ?? ""}\u0000${progress.status?.detail ?? ""}\u0000${progress.interaction ? "1" : "0"}`;
            if (payloadKey === lastPayloadKey) return;
            const card = buildFeishuCard(progress, Date.now() - startedAt);
            await this.patchCard(messageId, card, { retries: 0 });
            lastPayloadKey = payloadKey;
            updateCount += 1;
            lastUpdatedAt = Date.now();
          })
          .catch((error) => {
            disabled = true;
            console.error(`${this.logTag} 流式更新失败 message=${messageId}，停止中间更新:`, error);
          })
          .finally(() => {
            inFlight = false;
            schedule();
          });
      }, delay);
      timer.unref?.();
    };

    return {
      push: async (progress) => {
        if (disabled) return;
        latest = progress;
        schedule();
      },
      flush: async () => {
        // 先置 disabled 并清空 pending 快照，防止等待 updateTail 期间 finally(schedule) 重排定时器
        disabled = true;
        latest = undefined;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        await updateTail;
      },
    };
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    for (const controller of this.inflightCards.values()) {
      controller.abort();
    }
    this.inflightCards.clear();
    for (const pending of this.pendingAuthInputs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("服务正在关闭，认证已取消。"));
    }
    this.pendingAuthInputs.clear();
    this.authSessionGenerations.clear();
    this.messageScopes.clear();
    this.activeInteractiveCards.clear();
    this.replyExports.clear();
    await this.channel.disconnect().catch(() => undefined);
    // LarkChannel.disconnect() 在连接未完成时会提前返回；强制关闭底层 WSClient 并释放内部定时器，防止泄漏僵尸重连
    const internals = this.channel as unknown as {
      rawWsClient?: { close?: (opts?: Record<string, unknown>) => void };
      safety?: { dispose?: () => void };
      removeAllListeners?: () => void;
    };
    try {
      internals.removeAllListeners?.();
    } catch {
      // ignore
    }
    try {
      internals.rawWsClient?.close?.({});
    } catch {
      // ignore
    }
    try {
      internals.safety?.dispose?.();
    } catch {
      // ignore
    }
  }
}
