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
  instanceId = "default",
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
