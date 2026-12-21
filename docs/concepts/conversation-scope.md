# Conversation Scope：会话范围与隔离语义

本文说明 DI 如何在同一内部用户下区分私聊、群聊和话题会话，以及会话命令、队列、模型与用户数据的作用范围。稳定字段约束以[渠道适配协议](../protocols/channel-adapter.md)和 [Agent Backend 协议](../protocols/agent-backend.md)为准，当前实现状态以[功能矩阵](../feature-status.md)为准。

## 一、为什么需要 Scope

只有 `userId` 时，同一用户在私聊、不同群和不同话题中的消息会进入同一 Agent session，可能把私聊上下文带入群聊。DI 因此把一次会话定位为：

```text
userId + ConversationScope
```

```ts
interface ConversationScope {
  kind: "direct" | "group" | "thread";
  id: string; // 渠道提供的稳定 opaque ID
}
```

Scope 不创建新用户，也不改变身份绑定；它只在用户内部划分对话边界。

## 二、如何区分会话

飞书 Adapter 当前按消息位置映射。命名飞书应用实例 ID 会先并入 opaque Scope ID，因此不同应用中相同的 chat/thread ID 不会碰撞：

| 消息位置 | Scope | ID 来源 |
|----------|-------|---------|
| 私聊 | `direct` | `chatId` |
| 群内普通消息（`replyInThread: false`） | `group` | `chatId` |
| 群内首条根消息（`replyInThread: true`） | `thread` | 该根消息 `messageId`（与后续话题回复的 `rootId` 保持同一 Scope） |
| 群话题消息 | `thread` | 优先 `rootId`（`replyInThread: true` 时与首条根消息对齐），否则 `threadId` |

不同 `kind` 即使收到相同 ID 也不会视为同一范围。同一群中的不同用户仍有不同内部 `userId`，所以当前语义是“每个用户在每个群或话题中拥有自己的 Agent 会话”，不是全群共享会话。

Core 将 Scope 原样传给 Agent Backend。pi Backend 使用内部 runtime key：

```text
userId:kind:sha256(kind + NUL + scopeId)
```

Scope ID 必须非空且不超过 512 个字符。Session 目录只保存 SHA-256 摘要的前 24 个十六进制字符，不把原始 chat/thread ID 写入路径：

```text
{home}/.pi/agent/sessions/scopes/{kind}-{digest}/
```

未提供 Scope 的入口使用 `{home}/.pi/agent/sessions/`；`di ask` 每次任务使用独立 `direct` Scope（`cli:<uuid>`）并开启新会话，避免并发 CLI 调用相互覆盖或串入飞书会话（加 `--no-session` 时仅使用内存 Session）。

## 三、隔离与共享边界

### 按 `user + scope` 隔离

- 当前活动 session 和 session 历史目录；
- Agent runtime 缓存；
- 请求串行队列；
- 当前流式请求和普通用户 `/abort`；
- `/new`、`/resume`、`/session`、`/compact`、`/name`、`/fork`、`/clone`、`/tree`、`/export`、`/import` 的会话视图与操作目标。

### 按用户共享

- `workspace/` 与 `workspace/inbox/`；
- Provider 和模型定义；
- `auth.json` 认证；
- `settings.json` 与持久化默认模型/思考等级；
- Prompt Templates、Skills、Extensions 和 AGENTS.md。

因此，对话历史不会跨 Scope 流动，但用户在私聊完成的 Provider 认证、用户设置和 workspace 文件可以在其群聊或话题 Scope 中使用。

## 四、会话命令的效果

| 命令 | Scope 语义 |
|------|------------|
| `/new` | 只替换当前 Scope 的活动 session |
| `/resume` | 只列出并恢复当前 Scope 目录中的历史 session；不能用 session ID 穿透到其他 Scope |
| `/session` | 只统计当前 Scope 的活动 session |
| `/compact` | 只压缩当前 Scope 的上下文 |
| `/name` | 只修改当前 Scope 当前 session 的名称 |
| `/fork`、`/clone`、`/tree` | 只操作当前 Scope 的会话树和历史 |
| `/export` | 导出当前 Scope session；输出文件写入用户共享 workspace |
| `/import` | 从共享 workspace 读取 JSONL，但只替换当前 Scope 的活动 session |
| `/abort` | 只中止当前 Scope 的活动请求并取消其等待队列 |

管理员的 `runtime abort <userId>` 和 `runtime invalidate <userId>` 是用户级运维操作，会覆盖该用户的全部 Scope。

## 五、模型、认证和设置

- `/model`、`/thinking` 默认只改变当前 Scope 的当前 session。
- 带 `--default` 时还写入用户级持久设置，其他 Scope 在新建或重建 session 时读取该默认值；不会强行改写其他 Scope 已运行的 session。
- `/provider add/edit/remove/reset/auth/logout` 修改用户级共享配置或凭据。完成后 Backend 清理该用户全部 Scope 的底层缓存，使后续请求重新加载配置，但不会合并或交换各 Scope 的 session。
- `/settings` 和持久化 `/scoped-models` 属于用户级设置。

每个 Scope 的排队顺序独立，但 `maxPendingOperationsPerUser` 按同一用户全部 Scope 合计，避免通过创建大量话题绕过用户队列上限。

## 六、飞书卡片与话题细节

卡片回调本身不可靠地携带原始消息的完整话题信息。Adapter 在发送卡片时临时保存：

```text
card messageId → ConversationScope
```

回调按 card messageId 恢复原 Scope。映射有效期为 24 小时；服务重启或映射过期后，点击旧卡片会发送非破坏性的过期提示而不会覆写原卡片正文，也不会降级到私聊或其他默认 session。

当飞书实例启用默认 `replyInThread: true` 时，用户在群内发出的首条根消息会以自身 `messageId` 归入 `thread` Scope，机器人回复建立话题后，后续话题内消息的 `rootId` 与首条 `messageId` 一致，因此首轮与后续话题回复天然保持同一上下文。当显式配置 `replyInThread: false` 时，普通群消息仍归入 `group` Scope（`chatId`），不与已有话题混合。

## 七、生命周期

- 同一 `user + scope` 复用同一个有效 runtime handle；不同 Scope 使用不同 handle。
- Scope 空闲回收时，同时清理 session runtime、handle 和 binding，避免大量话题留下无界内存映射。
- 用户级配置变更只使全部 Scope 的底层缓存失效，Scope handle 和 session 归属保持不变。
- `di ask` 每次调用使用独立临时 Scope（`cli:<uuid>`），不与并发 CLI 或飞书 `direct/group/thread` Scope 混用历史。

## 八、相关实现

- 稳定类型：`packages/core/src/ports/platform/types.ts`
- Backend Port：`packages/core/src/ports/agent/agent-backend.ts`
- Core 透传：`packages/core/src/application/service.ts`
- Session 目录：`packages/core/src/domain/userspace/user-space.ts`
- pi runtime/cache/queue：`packages/core/src/infrastructure/pi/agent/pi-agent-backend.ts`
- 飞书映射：`apps/di/src/channels/feishu/feishu-policy.ts`
- 飞书卡片恢复：`apps/di/src/channels/feishu/feishu-adapter.ts`
