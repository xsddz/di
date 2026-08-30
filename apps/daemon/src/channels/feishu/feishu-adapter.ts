/**
 * 飞书渠道适配器：WebSocket 长连接接入（docs/03-platform.md）。
 *
 * 自闭环职责：事件接收、消息解析（MVP 仅 p2p 文本）、回复发送。
 * 只与核心层 PiService 交互，不感知会话/配置等内部组件。
 */
import * as lark from "@larksuiteoapi/node-sdk";
import type { IncomingMessage, OutgoingMessage, PlatformAdapter } from "@di/core";

export interface FeishuAdapterOptions {
  appId: string;
  appSecret: string;
}

/** im.message.receive_v1 事件中我们关心的部分 */
interface FeishuMessageEvent {
  message?: {
    chat_type?: string;
    message_type?: string;
    message_id?: string;
    content?: string;
  };
  sender?: { sender_id?: { open_id?: string } };
}

export class FeishuAdapter implements PlatformAdapter {
  readonly platform = "feishu";
  private wsClient: lark.WSClient | null = null;
  private apiClient: lark.Client;
  /** 飞书可能重投未及时确认的事件；按 message_id 去重 10 分钟 */
  private readonly seenMessages = new Map<string, number>();

  constructor(private readonly options: FeishuAdapterOptions) {
    this.apiClient = new lark.Client({
      appId: options.appId,
      appSecret: options.appSecret,
      domain: lark.Domain.Feishu,
    });
  }

  async initialize(
    handler: (message: IncomingMessage) => Promise<OutgoingMessage>,
  ): Promise<void> {
    const dispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": (data: FeishuMessageEvent) => {
        // 事件回调必须立即返回，让 SDK 及时确认；模型处理在后台继续
        void this.onMessage(data, handler).catch((error) => {
          console.error("[feishu] 处理消息失败:", error);
        });
      },
    });

    this.wsClient = new lark.WSClient({
      appId: this.options.appId,
      appSecret: this.options.appSecret,
      loggerLevel: lark.LoggerLevel.info,
    });
    await this.wsClient.start({ eventDispatcher: dispatcher });
    console.log("[feishu] WebSocket 长连接已建立，开始监听消息");
  }

  private async onMessage(
    data: FeishuMessageEvent,
    handler: (message: IncomingMessage) => Promise<OutgoingMessage>,
  ): Promise<void> {
    const msg = data.message;
    const openId = data.sender?.sender_id?.open_id;
    if (!msg || !openId) return;

    if (msg.message_id && !this.markMessageSeen(msg.message_id)) {
      console.log(`[feishu] 忽略重复消息: ${msg.message_id}`);
      return;
    }

    // MVP：仅处理单聊文本消息
    if (msg.chat_type !== "p2p" || msg.message_type !== "text") return;

    let text: string;
    try {
      text = (JSON.parse(msg.content ?? "{}") as { text?: string }).text ?? "";
    } catch {
      return;
    }
    text = text.trim();
    if (!text) return;
    // 飞书 @机器人 消息带 @_user_1 占位符
    text = text.replace(/@_user_\d+\s*/g, "").trim();
    if (!text) return;

    const reply = await handler({
      platform: this.platform,
      platformUserId: openId,
      text,
    });

    await this.apiClient.im.message.create({
      params: { receive_id_type: "open_id" },
      data: {
        receive_id: openId,
        msg_type: "text",
        content: JSON.stringify({ text: reply.text }),
      },
    });
  }

  /** 首次出现返回 true，10 分钟内重复出现返回 false */
  private markMessageSeen(messageId: string): boolean {
    const now = Date.now();
    const ttl = 10 * 60 * 1000;
    for (const [id, seenAt] of this.seenMessages) {
      if (now - seenAt > ttl) this.seenMessages.delete(id);
    }
    if (this.seenMessages.has(messageId)) return false;
    this.seenMessages.set(messageId, now);
    return true;
  }

  async shutdown(): Promise<void> {
    this.wsClient?.close?.();
    this.wsClient = null;
    this.seenMessages.clear();
  }
}
