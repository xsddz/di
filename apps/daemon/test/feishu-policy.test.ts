import assert from "node:assert/strict";
import test from "node:test";
import { feishuReplyOptions, shouldHandleFeishuMessage } from "../src/channels/feishu/feishu-policy.js";

test("Feishu group policy supports disabled, mention and open modes", () => {
  assert.equal(shouldHandleFeishuMessage({ chatType: "p2p", mentionedBot: false }, "disabled"), true);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: true }, "disabled"), false);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: false }, "mention"), false);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: true }, "mention"), true);
  assert.equal(shouldHandleFeishuMessage({ chatType: "group", mentionedBot: false }, "open"), true);
});

test("Feishu replies preserve threads and honor replyInThread default", () => {
  assert.deepEqual(feishuReplyOptions({ messageId: "p", chatType: "p2p" }, true), { replyTo: "p", replyInThread: false });
  assert.deepEqual(feishuReplyOptions({ messageId: "g", chatType: "group" }, true), { replyTo: "g", replyInThread: true });
  assert.deepEqual(feishuReplyOptions({ messageId: "g", chatType: "group" }, false), { replyTo: "g", replyInThread: false });
  assert.deepEqual(feishuReplyOptions({ messageId: "t", chatType: "group", threadId: "thread" }, false), { replyTo: "t", replyInThread: true });
});
