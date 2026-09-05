import assert from "node:assert/strict";
import test from "node:test";
import { feishuConversationScope, feishuReplyOptions, shouldHandleFeishuMessage } from "../src/channels/feishu/feishu-policy.js";

test("Feishu group policy supports disabled, mention and open modes", () => {
  assert.equal(shouldHandleFeishuMessage({ chatType: "p2p", mentionedBot: false }, "disabled"), true);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: true }, "disabled"), false);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: false }, "mention"), false);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: true }, "mention"), true);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: false }, "open"), true);
});

test("Feishu derives isolated direct, group and thread conversation scopes", () => {
  assert.deepEqual(feishuConversationScope({ chatType: "p2p", chatId: "dm" }, "primary"), { kind: "direct", id: "primary\0dm" });
  assert.deepEqual(feishuConversationScope({ chatType: "group", chatId: "group" }, "finance"), { kind: "group", id: "finance\0group" });
  assert.deepEqual(feishuConversationScope({ chatType: "group", chatId: "group", rootId: "root" }, "finance"), { kind: "thread", id: "finance\0root" });
  assert.deepEqual(feishuConversationScope({ chatType: "group", chatId: "group", rootId: "root", threadId: "thread" }, "research"), { kind: "thread", id: "research\0thread" });
  assert.notDeepEqual(
    feishuConversationScope({ chatType: "p2p", chatId: "same" }, "finance"),
    feishuConversationScope({ chatType: "p2p", chatId: "same" }, "research"),
  );
});

test("Feishu replies preserve threads and honor replyInThread default", () => {
  assert.deepEqual(feishuReplyOptions({ messageId: "p", chatType: "p2p" }, true), { replyTo: "p", replyInThread: false });
  assert.deepEqual(feishuReplyOptions({ messageId: "g", chatType: "group" }, true), { replyTo: "g", replyInThread: true });
  assert.deepEqual(feishuReplyOptions({ messageId: "g", chatType: "group" }, false), { replyTo: "g", replyInThread: false });
  assert.deepEqual(feishuReplyOptions({ messageId: "t", chatType: "group", threadId: "thread" }, false), { replyTo: "t", replyInThread: true });
});
