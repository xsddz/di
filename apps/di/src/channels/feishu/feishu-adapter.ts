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
  hasActiveInteractiveControls,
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
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 30 * 1024 * 1024;
const MAX_FEISHU_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_SCOPES = 10_000;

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
  private readonly activeInteractiveCards = new Map<string, { messageId: string; message: OutgoingMessage; elapsedMs?: number }>();
  private readonly inflightCards = new Map<string, AbortController>();

  constructor(private readonly options: FeishuAdapterOptions) {
    this.channel = lark.createLarkChannel({
      appId: options.appId,
      appSecret: options.appSecret,
      transport: "websocket",
      domain: options.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      source: "di-assistant",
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
    await this.channel.updateCard(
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
    const key = activeCardKey(scope, ownerOpenId);
    if (hasActiveInteractiveControls(message)) {
      await this.freezeActiveInteractiveCard(scope, ownerOpenId, messageId);
      this.activeInteractiveCards.set(key, { messageId, message, elapsedMs });
    } else if (this.activeInteractiveCards.get(key)?.messageId === messageId) {
      this.activeInteractiveCards.delete(key);
    }
  }

  private async freezeCardSnapshot(messageId: string, disabledTip: string): Promise<void> {
    const entry = this.messageScopes.get(messageId);
    if (!entry?.lastMessage || !hasActiveInteractiveControls(entry.lastMessage)) return;
    await this.channel.updateCard(
      messageId,
      buildFeishuCard(entry.lastMessage, entry.lastElapsedMs, { disabled: true, disabledTip }),
    ).catch(() => undefined);
  }

  private async restoreCardSnapshot(messageId: string): Promise<void> {
    const entry = this.messageScopes.get(messageId);
    if (!entry?.lastMessage) return;
    const revision = this.nextCardRevision(messageId);
    await this.channel.updateCard(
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
      await this.channel.updateCard(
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
    const parts = splitOutgoingMessage(result);
    const totalElapsed = Date.now() - startedAt;
    const elapsedFor = (part: OutgoingMessage): number | undefined => {
      if (!part.status) return undefined;
      if (needsPending || part.status.state === "processing" || Boolean(part.status.fields?.length)) {
        return totalElapsed;
      }
      return undefined;
    };
    const cards = parts.map((part) => buildFeishuCard(part, elapsedFor(part)));
    let startIndex = 0;
    if (cardMessageId) {
      try {
        await this.channel.updateCard(cardMessageId, cards[0]!);
        await this.trackInteractiveCard(cardMessageId, conversationScope, message.senderId, parts[0]!, elapsedFor(parts[0]!));
        startIndex = 1;
      } catch (error) {
        console.error(`${this.logTag} 更新回复卡片失败 message=${cardMessageId}，降级为新回复:`, error);
      }
    }
    for (let index = startIndex; index < cards.length; index++) {
      const part = parts[index]!;
      const sent = await this.channel.send(message.chatId, { card: cards[index]! }, this.replyOptions(message));
      await this.trackInteractiveCard(sent.messageId, conversationScope, message.senderId, part, elapsedFor(part));
    }
  }

  private async onCardAction(event: CardActionEvent, handler: PlatformMessageHandler): Promise<void> {
    if (this.handleSecretCardAction(event)) return;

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
        await this.channel.updateCard(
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

    const parts = splitOutgoingMessage(result);
    const totalElapsed = Date.now() - startedAt;
    const elapsedFor = (part: OutgoingMessage): number | undefined =>
      part.status && (part.status.state === "processing" || Boolean(part.status.fields?.length))
        ? totalElapsed
        : undefined;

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
      if (authProgressMessageId) {
        try {
          await this.channel.updateCard(authProgressMessageId, cards[0]!);
          await this.trackInteractiveCard(authProgressMessageId, conversationScope, ownerOpenId ?? event.operator.openId, parts[0]!, elapsedFor(parts[0]!));
          startIndex = 1;
        } catch {
          // 降级发新卡
        }
      }
      for (let index = startIndex; index < cards.length; index++) {
        const part = parts[index]!;
        const sent = await this.channel.send(event.chatId, { card: cards[index]! }, { replyTo: event.messageId });
        await this.trackInteractiveCard(sent.messageId, conversationScope, ownerOpenId ?? event.operator.openId, part, elapsedFor(part));
      }
      return;
    }

    const updatedRevision = this.nextCardRevision(event.messageId);
    const cards = parts.map((part, index) =>
      buildFeishuCard(part, elapsedFor(part), index === 0 ? { revision: updatedRevision } : undefined),
    );
    let startIndex = 0;
    try {
      await this.channel.updateCard(event.messageId, cards[0]!);
      await this.trackInteractiveCard(event.messageId, conversationScope, ownerOpenId ?? event.operator.openId, parts[0]!, elapsedFor(parts[0]!));
      startIndex = 1;
    } catch (error) {
      console.error(`${this.logTag} 更新交互卡片失败 message=${event.messageId}，降级为新回复:`, error);
    }
    for (let index = startIndex; index < cards.length; index++) {
      const part = parts[index]!;
      const sent = await this.channel.send(event.chatId, { card: cards[index]! }, { replyTo: event.messageId });
      await this.trackInteractiveCard(sent.messageId, conversationScope, ownerOpenId ?? event.operator.openId, part, elapsedFor(part));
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
      void this.channel.updateCard(
        current.messageId,
        this.buildFrozenAuthCard({ messageId: current.messageId, kind: current.kind, request: current.request }, "已替换"),
      ).catch(() => undefined);
    }

    const sent = await this.channel.send(chatId, { card }, { replyTo });
    // 若在等待 send 返回期间同一用户已发起新的认证输入，立即置灰本卡并拒绝，避免孤儿 Promise 永久挂起
    if (this.authSessionGenerations.get(operatorOpenId) !== generation) {
      void this.channel.updateCard(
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
        void this.channel.updateCard(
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
      void this.channel.updateCard(event.messageId, cancelledCard).catch(() => undefined);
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
      void this.channel.updateCard(event.messageId, retryCard).catch(() => undefined);
      return true;
    }

    this.pendingAuthInputs.delete(event.operator.openId);
    clearTimeout(pending.timer);
    const submitted: SubmittedAuthCard = { messageId: event.messageId, kind: pending.kind, request: pending.request };
    pending.onSubmitted?.(submitted);
    pending.resolve(value);
    void this.channel.updateCard(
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
   * 飞书流式更新器：最多每秒更新一次，只保留最新完整快照，所有 updateCard 串行执行。
   * 更新失败后停止中间更新；最终卡片仍由 onMessage 单独尝试写入。
   */
  private createProgressUpdater(messageId: string, startedAt: number): ProgressUpdater {
    let latest: OutgoingProgress | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let updateTail = Promise.resolve();
    let lastUpdatedAt = 0;
    let disabled = false;

    const schedule = () => {
      if (timer || disabled || !latest) return;
      const delay = Math.max(0, STREAM_UPDATE_INTERVAL_MS - (Date.now() - lastUpdatedAt));
      timer = setTimeout(() => {
        timer = undefined;
        const progress = latest;
        latest = undefined;
        if (!progress || disabled) return;
        updateTail = updateTail
          .then(async () => {
            if (disabled) return;
            await this.channel.updateCard(
              messageId,
              buildFeishuCard(progress, Date.now() - startedAt),
            );
            lastUpdatedAt = Date.now();
          })
          .catch((error) => {
            disabled = true;
            console.error(`${this.logTag} 流式更新失败 message=${messageId}，停止中间更新:`, error);
          })
          .finally(schedule);
      }, delay);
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
