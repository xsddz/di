# 飞书多机器人渠道实现（FeishuAdapter）

本文说明飞书渠道适配层（`apps/di/src/channels/feishu/`）如何自闭环实现渠道侧协议，不向 `@di/core` 泄漏任何飞书 SDK 或卡片 schema 细节。

---

## 一、实现的协议与能力声明

- [渠道适配协议](../protocols/channel-adapter.md)（`PlatformAdapter`，`platform = "feishu"`）
- [结构化交互协议](../protocols/interaction.md)（全部 6 类交互控件与全量注册 Action）
- [认证输入控制面](../protocols/secret-input.md)（独立 Card 2.0 密码表单与受控输入表单）
- [会话范围协议](../protocols/conversation-scope.md)（多实例隔离的 `direct` / `group` / `thread` 映射）

声明的 `PlatformCapabilities`（`apps/di/src/channels/feishu/feishu-adapter.ts`）：

```ts
{
  secretInput: true,
  requestInput: ["select", "text", "manual_code"],
  reply: true,
  update: true,
  richMessage: true,
  interactions: ["picker", "multi_picker", "confirmation", "actions", "toggles", "item_list"],
  streaming: true,
  files: { receive: true, send: true },
  images: { receive: true, send: true },
}
```

---

## 二、协议映射

### 2.1 连接、多实例装载与事件接入

| 协议要求 | 飞书实现 | 位置 |
|----------|----------|------|
| 多命名实例与热重载 | `createChannelSpecs` / `createChannelRegistry` 惰性构造实例工厂；`ChannelLifecycleManager` 响应 `SIGHUP` 增量对账，未变更机器人保持 WebSocket 在线不断线；启动与配置前拦截重复 `App ID` 与环境变量名冲突 | `channels/channel-registry.ts`、`channels/channel-manager.ts` |
| 长连接与域支持 | 基于 `@larksuiteoapi/node-sdk`（`LarkChannel`），支持飞书中国大陆（`feishu`）与国际版（`lark`），无需公网回调域名 | `feishu/feishu-adapter.ts`、`feishu/feishu-probe.ts` |
| 群策略过滤 | 支持 `mention`（群内 `@机器人` 回复）、`disabled`（仅私聊）、`open`（群内全部消息）；自动剥离平台 mention 占位符与 post 富文本资源占位符 | `feishu/feishu-policy.ts` |
| 凭据实测探针 | 调用 `tenant_access_token/internal` 与 `bot/v3/info` 校验凭据并提示机器人激活状态；禁止跟随重定向且不记录任何密钥 | `feishu/feishu-probe.ts` |

### 2.2 Conversation Scope 与群话题连续性

实例 ID 先与平台会话 ID 经 `NUL` 拼接再送入 Core，确保不同机器人实例间永不碰撞：

| 消息场景 | 映射 Scope | 说明 |
|----------|-----------|------|
| 私聊（`p2p`） | `{ kind: "direct", id: "${instanceId}\0${chatId}" }` | 每实例独立私聊上下文 |
| 群聊根消息（`replyInThread: true`，默认） | `{ kind: "thread", id: "${instanceId}\0${messageId}" }` | 机器人以话题回复建立线程后，第 2..N 轮话题消息 `rootId === messageId`，首轮与后续自然延续同一 Scope |
| 群聊根消息（`replyInThread: false`） | `{ kind: "group", id: "${instanceId}\0${chatId}" }` | 群内普通消息共享该用户在该群的 `group` Scope |
| 群话题内消息 | `{ kind: "thread", id: "${instanceId}\0${rootId || threadId}" }` | `replyInThread: true` 优先 `rootId` 对齐首轮根消息 |

卡片回调通过 `messageScopes`（24 小时 TTL，记录 `scope`、发起人 `ownerOpenId`、卡面修订号 `revision`）恢复原 Scope；服务重启或映射过期时发送非破坏性过期提示，绝不覆写原卡片正文，也不降级到私聊。

### 2.3 Card 2.0 渲染、流式进度与结构化交互

| 协议元素 | 飞书 Card JSON 2.0 映射 | 关键细节 |
|----------|------------------------|----------|
| `picker` | `select_static` + 可选底部辅助按钮行 | 选项截断与 `initial_option` 存在性校验；禁用态不输出非法 `disabled_tips` |
| `multi_picker` | `form` + `multi_select_static` + `form_action_type: "submit"` | 空选项安全退化；`selected_values` 过滤越界项 |
| `confirmation` | 主确认按钮（带语义 `confirm` 弹窗）+ 取消按钮 | `confirmTitle`/`confirmText` 长度限幅 |
| `actions` | 2 列按钮 `column_set`（`primary_filled` / `default` / `danger_filled`） | 支持按钮级原生二次确认框与禁用态 |
| `toggles` | 原生 `checker` 勾选器列表 | `show_strikethrough: false`；禁用态同步下发 `disabled_tips` |
| `item_list` | 每行 `column_set`（左文右上下文按钮）+ 底部可选 `addPicker` | 支持只读 `badge` 标签与行内 `confirm` |
| 长文本与代码分卡 | 最终 Card 2.0 JSON 字节预算（`≤ 28_000` B，低于飞书 30 KB 硬上限）+ 单卡 Markdown 表格数上限（`≤ 4` 个） | 代理对安全、围栏代码块自动闭合重开并保留缩进、表格前紧邻标题整体随表迁移；流式截断同样遵守双上限 |
| 流式进度与底部图标 | 占位卡 + 自适应节流（1s→1.5s→2.5s）+ `patchFeishuCard`（校验 `res.code !== 0` 与瞬断重试）+ 纯图标 `interactive_container`（生成中 `stop_outlined`、完成态 `cloud-download_outlined`） | `flush()` 先置 `disabled` 防迟到更新覆写终稿；终稿 PATCH 失败自动降级发新卡（支持纯文本兜底）并清理原流式卡；完成态点击下载图标由渠道层 LRU 缓存直接回传完整 `.md` 文件（不侵入 Core） |
| 重复点击防吞 | 每次卡面变更递增 `revision` 写入元素 `name` / 回调 `_v` | 绕过 SDK 128 字符去重窗口对同控件重复切换（如开关开→关→开）的误吞 |

### 2.4 媒体收发与 Secret Input 控制面

- **入站附件**：使用 `rawClient.im.v1.messageResource.get({ path: { message_id, file_key }, params: { type } })` 配合有界流式读取（增量字节上限 + `AbortSignal`），防止超大附件 OOM；识别图片魔数并转为标准 `IncomingAttachment`。
- **出站附件**：两阶段上传发送；图片超过飞书 10 MiB 图片上限时自动降级为文件消息发送，上传失败绝不误报成功。
- **认证控制面（`requestSecret` / `requestInput`）**：
  - 仅在私聊（`p2p`）发起；使用 Card 2.0 根级 `form`（`input_type: "password"` 或 `select_static` / 普通 `input`），**强制设置 `config.update_multi: true`** 与 **`max_length <= 1000`** 以满足飞书 Schema 与原地刷新要求；
  - 开启 `includeRawEvent` 仅在 `onCardAction()` 内部读取 `raw.action.form_value`，绝不落盘、不记日志、不传入 Core；
  - 同一用户新认证卡片立即失效并拒绝旧卡片 Promise（代次号防护），提交/取消/超时/关停后原地锁定状态卡。

---

## 三、模块边界与测试守护

- **边界约束**：`@larksuiteoapi/node-sdk` 仅存在于 `apps/di/package.json` 与 `apps/di/src/channels/feishu/`；Core 零飞书依赖。
- **自动化测试**：
  - [card-renderer.test.ts](../../apps/di/test/card-renderer.test.ts)：UTF-8 字节分卡、代码缩进保留、6 类控件与冻结态、修订号防重、认证卡 `update_multi` 与 `max_length`；
  - [feishu-policy.test.ts](../../apps/di/test/feishu-policy.test.ts)：群策略、`replyInThread` 首轮/续轮同 Scope、占位卡判定；
  - [multi-bot.test.ts](../../apps/di/test/multi-bot.test.ts)、[service-config.test.ts](../../apps/di/test/service-config.test.ts)：多实例注册、重复 App ID 拦截、热重载对账与探针无密钥泄漏。
