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
const MAX_MESSAGE_SCOPES = 10_000;

function imageMimeType(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

function mimeFromFileName(name: string): string {
  const extension = name.toLowerCase().split(".").pop();
  const types: Record<string, string> = {
    txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv",
    pdf: "application/pdf", html: "text/html", xml: "application/xml", yaml: "application/yaml",
    yml: "application/yaml", js: "text/javascript", ts: "text/typescript", py: "text/x-python",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    zip: "application/zip",
  };
  return (extension && types[extension]) || "application/octet-stream";
}

interface ProgressUpdater {
  push(progress: OutgoingProgress): Promise<void>;
  flush(): Promise<void>;
}

interface PendingAuthInput {
  operatorOpenId: string;
  messageId: string;
  kind: "secret" | "input";
  resolve(value: string): void;
  reject(error: Error): void;
  onSubmitted?: (messageId: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

const VALID_INTERACTION_ACTION = /^[a-z][a-z0-9._-]{1,63}$/;

export class FeishuAdapter implements PlatformAdapter {
  readonly platform = "feishu";
  readonly capabilities: PlatformCapabilities = {
    secretInput: true,
    requestInput: ["select", "text", "manual_code"],
    reply: true,
    update: true,
    richMessage: true,
    interactions: ["picker", "confirmation", "actions"],
    streaming: true,
    files: { receive: true, send: true },
    images: { receive: true, send: true },
  };
  private readonly channel: ReturnType<typeof lark.createLarkChannel>;
  private readonly pendingAuthInputs = new Map<string, PendingAuthInput>();
  private readonly messageScopes = new Map<string, { scope: ConversationScope; ownerOpenId?: string; expiresAt: number }>();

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

  async initialize(handler: PlatformMessageHandler): Promise<void> {
    this.channel.on("message", (message) => {
      // 立即归还事件控制权；耗时的模型调用在核心用户队列中运行
      void this.onMessage(message, handler).catch((error) => {
        console.error(`${this.logTag} 处理消息失败:`, error);
      });
    });

    this.channel.on("cardAction", (event) => {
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

  private rememberScope(messageId: string, scope: ConversationScope, ownerOpenId?: string): void {
    const now = Date.now();
    for (const [id, item] of this.messageScopes) if (item.expiresAt <= now) this.messageScopes.delete(id);
    while (this.messageScopes.size >= MAX_MESSAGE_SCOPES) {
      const oldest = this.messageScopes.keys().next().value as string | undefined;
      if (!oldest) break;
      this.messageScopes.delete(oldest);
    }
    this.messageScopes.set(messageId, { scope, ownerOpenId, expiresAt: now + 24 * 60 * 60 * 1000 });
  }

  private async closeSubmittedAuthCards(cardIds: string[]): Promise<void> {
    for (const cardId of cardIds) {
      await this.channel.updateCard(cardId, buildFeishuCard({
        title: "认证表单已关闭",
        text: "本次认证流程已结束，结果已更新到原消息。",
      })).catch(() => undefined);
    }
  }

  private async onMessage(message: NormalizedMessage, handler: PlatformMessageHandler): Promise<void> {
    if (!shouldHandleFeishuMessage(message, this.options.groupMode ?? "disabled")) return;
    const conversationScope = feishuConversationScope(message, this.options.instanceId);
    this.rememberScope(message.messageId, conversationScope, message.senderId);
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

    const startedAt = Date.now();
    let cardMessageId: string | undefined;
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
      } catch (error) {
        console.error(`${this.logTag} 发送占位卡片失败，将在完成后直接回复:`, error);
      }
    }

    const progressUpdater = cardMessageId
      ? this.createProgressUpdater(cardMessageId, startedAt)
      : undefined;

    const submittedAuthCardIds: string[] = [];
    const onSubmittedCard = (id: string) => { submittedAuthCardIds.push(id); };
    let result: OutgoingMessage;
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
            attachments: await this.downloadAttachments(mediaResources),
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
      result = {
        title: "处理失败",
        text: error instanceof Error ? error.message : String(error),
        status: { state: "error", label: "处理失败" },
      };
    } finally {
      if (submittedAuthCardIds.length > 0) {
        await this.closeSubmittedAuthCards(submittedAuthCardIds);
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
    const cards = parts.map((part) => buildFeishuCard(part, part.status ? Date.now() - startedAt : undefined));
    let startIndex = 0;
    if (cardMessageId) {
      try {
        await this.channel.updateCard(cardMessageId, cards[0]!);
        startIndex = 1;
      } catch (error) {
        console.error(`${this.logTag} 更新回复卡片失败 message=${cardMessageId}，降级为新回复:`, error);
      }
    }
    for (let index = startIndex; index < cards.length; index++) {
      const sent = await this.channel.send(message.chatId, { card: cards[index]! }, this.replyOptions(message));
      this.rememberScope(sent.messageId, conversationScope, message.senderId);
    }
  }

  private async onCardAction(event: CardActionEvent, handler: PlatformMessageHandler): Promise<void> {
    if (this.handleSecretCardAction(event)) return;

    const scopeEntry = this.messageScopes.get(event.messageId);
    if (!scopeEntry) {
      await this.channel.updateCard(event.messageId, buildFeishuCard({
        title: "操作已过期",
        text: "服务重启或卡片超过有效期，请重新执行对应命令。",
      })).catch(() => undefined);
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

    const value =
      event.action.value && typeof event.action.value === "object"
        ? (event.action.value as Record<string, unknown>)
        : {};
    const action = typeof value.action === "string" ? value.action : event.action.name;
    const interactionValue =
      event.action.option ??
      (typeof value.value === "string" ? value.value : undefined) ??
      (typeof value.token === "string" ? value.token : undefined);
    if (!action || !VALID_INTERACTION_ACTION.test(action) || !interactionValue) return;

    const startedAt = Date.now();
    const progressUpdater = this.createProgressUpdater(event.messageId, startedAt);
    const isDirectChat = conversationScope.kind === "direct";
    const submittedAuthCardIds: string[] = [];
    const onSubmittedCard = (id: string) => { submittedAuthCardIds.push(id); };
    let result: OutgoingMessage;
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
        requestSecret: isDirectChat ? (request) => this.requestSecretFromCardAction(event, request, onSubmittedCard) : undefined,
        requestInput: isDirectChat ? (request) => this.requestInputFromCardAction(event, request, onSubmittedCard) : undefined,
      });
    } catch (error) {
      result = {
        title: "命令执行失败",
        text: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (submittedAuthCardIds.length > 0) {
        await this.closeSubmittedAuthCards(submittedAuthCardIds);
      }
    }

    await progressUpdater.flush();
    if (result.suppressUpdate) {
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
    const cards = parts.map((part) => buildFeishuCard(part, part.status ? Date.now() - startedAt : undefined));
    let startIndex = 0;
    try {
      await this.channel.updateCard(event.messageId, cards[0]!);
      this.rememberScope(event.messageId, conversationScope, ownerOpenId ?? event.operator.openId);
      startIndex = 1;
    } catch (error) {
      console.error(`${this.logTag} 更新交互卡片失败 message=${event.messageId}，降级为新回复:`, error);
    }
    for (let index = startIndex; index < cards.length; index++) {
      const sent = await this.channel.send(event.chatId, { card: cards[index]! }, { replyTo: event.messageId });
      this.rememberScope(sent.messageId, conversationScope, ownerOpenId ?? event.operator.openId);
    }
  }

  private requestSecret(
    message: NormalizedMessage,
    request: SecretInputRequest,
    onSubmitted?: (messageId: string) => void,
  ): Promise<string> {
    if (message.chatType !== "p2p") return Promise.reject(new Error("秘密输入只允许在机器人单聊中进行。"));
    return this.openAuthInput(message.chatId, message.senderId, "secret", request.timeoutMs, message.messageId, buildSecretInputCard(request), onSubmitted);
  }

  private requestSecretFromCardAction(
    event: CardActionEvent,
    request: SecretInputRequest,
    onSubmitted?: (messageId: string) => void,
  ): Promise<string> {
    return this.openAuthInput(event.chatId, event.operator.openId, "secret", request.timeoutMs, event.messageId, buildSecretInputCard(request), onSubmitted);
  }

  private requestInput(
    message: NormalizedMessage,
    request: RequestInputRequest,
    onSubmitted?: (messageId: string) => void,
  ): Promise<string> {
    if (message.chatType !== "p2p") return Promise.reject(new Error("认证输入只允许在机器人单聊中进行。"));
    return this.openAuthInput(message.chatId, message.senderId, "input", request.timeoutMs, message.messageId, buildRequestInputCard(request), onSubmitted);
  }

  private requestInputFromCardAction(
    event: CardActionEvent,
    request: RequestInputRequest,
    onSubmitted?: (messageId: string) => void,
  ): Promise<string> {
    return this.openAuthInput(event.chatId, event.operator.openId, "input", request.timeoutMs, event.messageId, buildRequestInputCard(request), onSubmitted);
  }

  private async openAuthInput(
    chatId: string,
    operatorOpenId: string,
    kind: "secret" | "input",
    requestedTimeoutMs: number | undefined,
    replyTo: string,
    card: object,
    onSubmitted?: (messageId: string) => void,
  ): Promise<string> {
    const current = this.pendingAuthInputs.get(operatorOpenId);
    if (current) {
      this.pendingAuthInputs.delete(operatorOpenId);
      clearTimeout(current.timer);
      current.reject(new Error("认证流程已被新的输入请求替换。"));
    }

    const sent = await this.channel.send(chatId, { card }, { replyTo });
    const timeoutMs = Math.min(Math.max(requestedTimeoutMs ?? 10 * 60 * 1000, 30_000), 10 * 60 * 1000);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingAuthInputs.get(operatorOpenId);
        if (!pending || pending.messageId !== sent.messageId) return;
        this.pendingAuthInputs.delete(operatorOpenId);
        reject(new Error("认证输入已超时，请重新执行 /provider auth。"));
        void this.channel.updateCard(sent.messageId, buildFeishuCard({
          title: "认证已超时",
          text: "请重新执行 /provider auth <provider> 发起认证。",
        })).catch(() => undefined);
      }, timeoutMs);
      this.pendingAuthInputs.set(operatorOpenId, {
        operatorOpenId,
        messageId: sent.messageId,
        kind,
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
      void this.channel.updateCard(event.messageId, buildFeishuCard({
        title: "认证已取消",
        text: "未保存任何认证信息。",
      })).catch(() => undefined);
      return true;
    }

    const formValue = raw?.action?.form_value;
    let form: Record<string, unknown> | undefined;
    if (formValue && typeof formValue === "object") {
      form = formValue as Record<string, unknown>;
    } else if (typeof formValue === "string" && formValue.length <= 4_096) {
      try {
        const parsed = JSON.parse(formValue) as unknown;
        if (parsed && typeof parsed === "object") form = parsed as Record<string, unknown>;
      } catch {
        // 非法表单不回显原始内容。
      }
    }
    const value = pending.kind === "secret"
      ? (typeof form?.secret === "string" ? form.secret : undefined)
      : event.action.option ??
        (typeof raw?.action?.option === "string" ? raw.action.option : undefined) ??
        (typeof form?.auth_input === "string" ? form.auth_input : undefined);
    if (!value) return false;

    this.pendingAuthInputs.delete(event.operator.openId);
    clearTimeout(pending.timer);
    pending.onSubmitted?.(event.messageId);
    pending.resolve(value);
    void this.channel.updateCard(event.messageId, buildFeishuCard({
      title: "认证信息已提交",
      text: "正在完成登录，结果将更新到原消息…",
      status: { state: "processing", label: "认证中" },
    })).catch(() => undefined);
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
      if (attachment.type === "image") {
        await this.channel.send(chatId, { image: { source: data } }, options);
      } else {
        await this.channel.send(
          chatId,
          { file: { source: data, fileName: attachment.name } },
          options,
        );
      }
    }
  }

  private async downloadAttachments(
    resources: NormalizedMessage["resources"],
  ): Promise<IncomingAttachment[]> {
    if (resources.length > MAX_ATTACHMENTS) {
      throw new Error(`一次最多处理 ${MAX_ATTACHMENTS} 个附件。`);
    }

    const attachments: IncomingAttachment[] = [];
    let totalBytes = 0;
    for (const [index, resource] of resources.entries()) {
      if (resource.type !== "image" && resource.type !== "file") continue;
      const data = await this.channel.downloadResource(resource.fileKey, resource.type);
      if (data.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(`附件 ${resource.fileName ?? index + 1} 超过 20 MiB 限制。`);
      }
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
      attachments.push({
        type: resource.type,
        name: resource.fileName || `image-${index + 1}${extension}`,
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
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        await updateTail;
        // 最终卡片即将覆盖，未发送的中间快照无需再写入。
        latest = undefined;
      },
    };
  }

  async shutdown(): Promise<void> {
    for (const pending of this.pendingAuthInputs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("服务正在关闭，认证已取消。"));
    }
    this.pendingAuthInputs.clear();
    this.messageScopes.clear();
    await this.channel.disconnect();
  }
}
