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
  IncomingMessage,
  OutgoingMessage,
  PlatformAdapter,
  PlatformCapabilities,
} from "@di/core";
import { buildFeishuCard, buildPendingCard } from "./card-renderer.js";

export interface FeishuAdapterOptions {
  appId: string;
  appSecret: string;
}

type MessageHandler = (message: IncomingMessage) => Promise<OutgoingMessage>;

export class FeishuAdapter implements PlatformAdapter {
  readonly platform = "feishu";
  readonly capabilities: PlatformCapabilities = {
    reply: true,
    update: true,
    richMessage: true,
    interactions: ["picker"],
    streaming: false,
    files: false,
    images: false,
  };
  private readonly channel: ReturnType<typeof lark.createLarkChannel>;

  constructor(private readonly options: FeishuAdapterOptions) {
    this.channel = lark.createLarkChannel({
      appId: options.appId,
      appSecret: options.appSecret,
      transport: "websocket",
      domain: lark.Domain.Feishu,
      source: "di-assistant",
      safety: {
        dedup: { ttl: 10 * 60 * 1000, maxEntries: 10_000 },
        // 核心层已经按用户串行；关闭渠道锁，避免快速连续消息被静默丢弃
        chatQueue: { enabled: false },
      },
      policy: {
        dmMode: "open",
        requireMention: false,
      },
      outbound: {
        retry: { maxAttempts: 3, baseDelayMs: 500 },
      },
      loggerLevel: lark.LoggerLevel.info,
    });
  }

  async initialize(handler: MessageHandler): Promise<void> {
    this.channel.on("message", (message) => {
      // 立即归还事件控制权；耗时的模型调用在核心用户队列中运行
      void this.onMessage(message, handler).catch((error) => {
        console.error("[feishu] 处理消息失败:", error);
      });
    });

    this.channel.on("cardAction", (event) => {
      // 回调需在 3 秒内确认，因此异步处理并原地更新卡片
      void this.onCardAction(event, handler).catch((error) => {
        console.error("[feishu] 处理卡片操作失败:", error);
      });
    });

    this.channel.on("reconnecting", () => {
      console.warn("[feishu] WebSocket 连接中断，正在重连…");
    });
    this.channel.on("reconnected", () => {
      console.log("[feishu] WebSocket 已重新连接");
    });
    this.channel.on("error", (error) => {
      console.error(`[feishu] 渠道错误 (${error.code}):`, error.message);
    });

    await this.channel.connect();
    console.log("[feishu] WebSocket 长连接已建立，开始监听消息与卡片回调");
  }

  private async onMessage(message: NormalizedMessage, handler: MessageHandler): Promise<void> {
    // 当前阶段仅处理单聊文本；群聊与文件在后续阶段开放
    if (message.chatType !== "p2p" || message.rawContentType !== "text") return;
    const text = message.content.trim();
    if (!text) return;

    const startedAt = Date.now();
    let cardMessageId: string | undefined;
    // 普通对话和会调用模型的 /compact 需要等待反馈；其余本地命令直接回复。
    const needsPending = !text.startsWith("/") || /^\/compact(?:\s|$)/i.test(text);
    if (needsPending) {
      try {
        const sent = await this.channel.send(
          message.chatId,
          { card: buildPendingCard() },
          { replyTo: message.messageId },
        );
        cardMessageId = sent.messageId;
      } catch (error) {
        console.error("[feishu] 发送占位卡片失败，将在完成后直接回复:", error);
      }
    }

    let result: OutgoingMessage;
    try {
      result = await handler({
        type: "text",
        platform: this.platform,
        platformUserId: message.senderId,
        displayName: message.senderName,
        text,
      });
    } catch (error) {
      result = {
        title: "处理失败",
        text: error instanceof Error ? error.message : String(error),
        status: { state: "error", label: "处理失败" },
      };
    }

    const finalCard = buildFeishuCard(result, Date.now() - startedAt);
    if (cardMessageId) {
      try {
        await this.channel.updateCard(cardMessageId, finalCard);
        return;
      } catch (error) {
        console.error(`[feishu] 更新回复卡片失败 message=${cardMessageId}，降级为新回复:`, error);
      }
    }

    await this.channel.send(message.chatId, { card: finalCard }, { replyTo: message.messageId });
  }

  private async onCardAction(event: CardActionEvent, handler: MessageHandler): Promise<void> {
    const value =
      event.action.value && typeof event.action.value === "object"
        ? (event.action.value as Record<string, unknown>)
        : {};
    const action = typeof value.action === "string" ? value.action : event.action.name;

    if (!event.action.option) return;

    if (action !== "model.select" && action !== "session.select") return;

    const startedAt = Date.now();
    let result: OutgoingMessage;
    try {
      result = await handler({
        type: "interaction",
        platform: this.platform,
        platformUserId: event.operator.openId,
        displayName: event.operator.name,
        action,
        value: event.action.option,
      });
    } catch (error) {
      result = {
        title: "命令执行失败",
        text: error instanceof Error ? error.message : String(error),
      };
    }

    await this.channel.updateCard(
      event.messageId,
      buildFeishuCard(result, Date.now() - startedAt),
    );
  }

  async shutdown(): Promise<void> {
    await this.channel.disconnect();
  }
}
