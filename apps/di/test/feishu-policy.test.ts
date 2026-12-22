import assert from "node:assert/strict";
import test from "node:test";
import {
  extractFeishuMessageText,
  feishuConversationScope,
  feishuPendingCardHint,
  feishuReplyOptions,
  shouldHandleFeishuMessage,
  shouldSendFeishuPendingCard,
} from "../src/channels/feishu/feishu-policy.js";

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

test("Feishu extracts text from text and post messages while stripping platform resource placeholders", () => {
  assert.equal(
    extractFeishuMessageText({ rawContentType: "text", content: "  你好  ", resources: [] }),
    "你好",
  );
  assert.equal(
    extractFeishuMessageText({
      rawContentType: "post",
      content: "**标题**\n\n帮我看下这张图\n![image](img_v3_secret_key)\n补充说明",
      resources: [{ type: "image", fileKey: "img_v3_secret_key" }],
    }),
    "**标题**\n\n帮我看下这张图\n\n补充说明",
  );
  assert.equal(
    extractFeishuMessageText({
      rawContentType: "post",
      content: "![image](img_v3_only)",
      resources: [{ type: "image", fileKey: "img_v3_only" }],
    }),
    "",
  );
  assert.equal(
    extractFeishuMessageText({
      rawContentType: "post",
      content: "查看外链 ![image](https://example.com/a.png)",
      resources: [],
    }),
    "查看外链 ![image](https://example.com/a.png)",
  );
  assert.equal(
    extractFeishuMessageText({ rawContentType: "image", content: "[image]", resources: [{ type: "image", fileKey: "img_1" }] }),
    "",
  );
});

test("Feishu skips pending card for /init and instant commands", () => {
  assert.equal(shouldSendFeishuPendingCard("/init alice", false), false);
  assert.equal(shouldSendFeishuPendingCard("/help", false), false);
  assert.equal(shouldSendFeishuPendingCard("/logout", false), false);
  assert.equal(shouldSendFeishuPendingCard("/login anthropic", false), true);
  assert.equal(shouldSendFeishuPendingCard("/compact", false), true);
  assert.equal(shouldSendFeishuPendingCard("你好", false), true);
  assert.equal(shouldSendFeishuPendingCard("", true), true);

  assert.equal(feishuPendingCardHint("!ls -a", false).label, "运行中");
  assert.equal(feishuPendingCardHint("!ls -a", false).stopLabel, "停止");
  assert.equal(feishuPendingCardHint("/compact", false).label, "压缩中");
  assert.equal(feishuPendingCardHint("/compact", false).abortable, false);
  assert.equal(feishuPendingCardHint("/export", false).label, "导出中");
  assert.equal(feishuPendingCardHint("/reload", false).label, "重载中");
  assert.equal(feishuPendingCardHint("", true).text, "正在处理附件…");
  assert.equal(feishuPendingCardHint("你好", false).text, "思考中…");
  assert.equal(feishuPendingCardHint("你好", false).abortable, true);

  // /tree <id> summarize triggers LLM summary pending card
  assert.equal(shouldSendFeishuPendingCard("/tree 2 summarize", false), true);
  assert.equal(shouldSendFeishuPendingCard("/tree 2", false), false);
  assert.equal(feishuPendingCardHint("/tree 2 summarize", false).label, "摘要中");
  assert.equal(feishuPendingCardHint("/tree 2 summarize", false).abortable, true);
});

test("Feishu group replyInThread keeps Turn 1 root message and Turn 2 thread replies in the same conversation scope", () => {
  const turn1 = feishuConversationScope(
    { chatType: "group", chatId: "oc_group", messageId: "om_root_1" },
    "abc",
    { replyInThread: true },
  );
  const turn2 = feishuConversationScope(
    { chatType: "group", chatId: "oc_group", messageId: "om_reply_2", rootId: "om_root_1", threadId: "omt_thread_1" },
    "abc",
    { replyInThread: true },
  );
  assert.deepEqual(turn1, { kind: "thread", id: "abc\0om_root_1" });
  assert.deepEqual(turn2, turn1);

  // Topic groups (话题群) where Turn 1 already carries threadId=omt_1 and messageId=om_topic_root
  const topicTurn1 = feishuConversationScope(
    { chatType: "group", chatId: "oc_topic_group", messageId: "om_topic_root", threadId: "omt_1" },
    "abc",
    { replyInThread: true },
  );
  const topicTurn2 = feishuConversationScope(
    { chatType: "group", chatId: "oc_topic_group", messageId: "om_topic_reply", rootId: "om_topic_root", threadId: "omt_1" },
    "abc",
    { replyInThread: true },
  );
  assert.deepEqual(topicTurn1, { kind: "thread", id: "abc\0om_topic_root" });
  assert.deepEqual(topicTurn2, topicTurn1);

  // When replyInThread is false, root group message stays in group scope
  const nonThread = feishuConversationScope(
    { chatType: "group", chatId: "oc_group", messageId: "om_root_1" },
    "abc",
    { replyInThread: false },
  );
  assert.deepEqual(nonThread, { kind: "group", id: "abc\0oc_group" });
});
