import type { NormalizedMessage } from "@larksuiteoapi/node-sdk";

export type FeishuGroupMode = "disabled" | "mention" | "open";

export function shouldHandleFeishuMessage(message: Pick<NormalizedMessage, "chatType" | "mentionedBot">, mode: FeishuGroupMode): boolean {
  if (message.chatType === "p2p") return true;
  if (mode === "disabled") return false;
  return mode === "open" || message.mentionedBot;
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
