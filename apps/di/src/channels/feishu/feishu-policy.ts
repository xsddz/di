import type { NormalizedMessage } from "@larksuiteoapi/node-sdk";
import type { ConversationScope } from "@di/core";

export type FeishuGroupMode = "disabled" | "mention" | "open";

export function shouldHandleFeishuMessage(message: Pick<NormalizedMessage, "chatType" | "mentionedBot">, mode: FeishuGroupMode): boolean {
  if (message.chatType === "p2p") return true;
  if (mode === "disabled") return false;
  return mode === "open" || message.mentionedBot;
}

export function feishuConversationScope(
  message: Pick<NormalizedMessage, "chatType" | "chatId" | "threadId" | "rootId">,
  instanceId: string,
): ConversationScope {
  const scoped = (id: string) => `${instanceId}\0${id}`;
  if (message.chatType === "p2p") return { kind: "direct", id: scoped(message.chatId) };
  const threadId = message.threadId ?? message.rootId;
  return threadId ? { kind: "thread", id: scoped(threadId) } : { kind: "group", id: scoped(message.chatId) };
}

export function feishuReplyOptions(
  message: Pick<NormalizedMessage, "messageId" | "chatType" | "threadId">,
  replyInThread: boolean,
): { replyTo: string; replyInThread?: boolean } {
  return {
    replyTo: message.messageId,
    replyInThread: message.chatType === "group" && (message.threadId !== undefined || replyInThread),
  };
}

/**
 * 提取飞书消息中的纯文本内容：
 * - text：直接使用规范化后的文本；
 * - post（富文本/图文混发）：保留正文并移除 SDK 注入的平台资源占位符，避免平台 file_key/image_key 泄漏到 Core；
 * - 其他纯媒体类型（image/file 等）：无独立正文，返回空字符串。
 */
export function extractFeishuMessageText(
  message: Pick<NormalizedMessage, "rawContentType" | "content" | "resources">,
): string {
  if (message.rawContentType === "text") {
    return message.content.trim();
  }
  if (message.rawContentType !== "post") {
    return "";
  }
  let text = message.content;
  for (const resource of message.resources) {
    if (!resource.fileKey) continue;
    text = text.replaceAll(`![image](${resource.fileKey})`, "");
    text = text.replaceAll(`<file key="${resource.fileKey}"/>`, "");
  }
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (text === "[rich text message]") return "";
  return text;
}

/** 判断消息是否应先发送“正在思考…”占位卡片；纯本地快速命令直接回复。 */
export function shouldSendFeishuPendingCard(text: string, hasMedia: boolean): boolean {
  if (hasMedia || !text.startsWith("/")) return true;
  if (/^\/(?:compact|export|import|reload|login|skill:)(?:\s|$)/i.test(text)) return true;
  if (/^\/provider\s+(?:add|edit|save|auth)(?:\s|$)/i.test(text)) return true;
  return !/^\/(?:init|help|new|session|abort|compact|resume|thinking|model|settings|scoped-models|provider|logout|name|fork|clone|tree|export|import|reload|admin)(?:\s|$)/i.test(text);
}
