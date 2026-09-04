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
  assert.deepEqual(feishuConversationScope({ chatType: "p2p", chatId: "dm" }), { kind: "direct", id: "dm" });
  assert.deepEqual(feishuConversationScope({ chatType: "group", chatId: "group" }), { kind: "group", id: "group" });
  assert.deepEqual(feishuConversationScope({ chatType: "group", chatId: "group", rootId: "root" }), { kind: "thread", id: "root" });
  assert.deepEqual(feishuConversationScope({ chatType: "group", chatId: "group", rootId: "root", threadId: "thread" }), { kind: "thread", id: "thread" });
});

test("Feishu replies preserve threads and honor replyInThread default", () => {
  assert.deepEqual(feishuReplyOptions({ messageId: "p", chatType: "p2p" }, true), { replyTo: "p", replyInThread: false });
  assert.deepEqual(feishuReplyOptions({ messageId: "g", chatType: "group" }, true), { replyTo: "g", replyInThread: true });
  assert.deepEqual(feishuReplyOptions({ messageId: "g", chatType: "group" }, false), { replyTo: "g", replyInThread: false });
  assert.deepEqual(feishuReplyOptions({ messageId: "t", chatType: "group", threadId: "thread" }, false), { replyTo: "t", replyInThread: true });
});
