# 会话范围协议（Conversation Scope）

本文定义 DI 在同一内部用户下隔离私聊、群聊、话题与一次性任务的稳定范围模型，以及会话命令、队列、模型和用户数据的作用边界。

代码真源：

- `packages/core/src/ports/platform/types.ts`（`ConversationScope`）
- `packages/core/src/domain/userspace/user-space.ts`（Scope 目录映射）

---

## 一、核心模型

只有 `userId` 时，同一用户在私聊、不同群和不同话题中的消息会进入同一 Agent session，可能把私聊上下文泄漏到群聊。DI 将一次独立对话定位为：

```text
userId + ConversationScope
```

```ts
interface ConversationScope {
  kind: "direct" | "group" | "thread";
  id: string; // 渠道提供的稳定、不含秘密的 opaque ID（非空且 ≤ 512 字符）
}
```

规则：

- Scope 不创建新用户，也不改变身份绑定；它只在用户内部划分对话边界；
- 不同 `kind` 即使 `id` 相同也不视为同一范围；
- 同一群中的不同成员拥有不同 `userId`，因此当前语义为「每用户在每群/每话题拥有独立会话」，而非全群共享会话；
- 渠道多实例场景下，渠道必须将 `channelInstanceId` 纳入 opaque `id` 生成，避免不同机器人实例间发生 ID 碰撞；
- Backend 不得将原始 `scope.id` 直接作为磁盘路径，必须经由稳定哈希映射：

```text
digest24   = sha256(kind + NUL + scopeId).slice(0, 24)
runtimeKey = userId:kind:{digest24}
```

各 Backend 须按 `{kind}-{digest24}` 划分彼此隔离的持久化会话目录（不得把原始渠道 ID 直接写入路径）；未提供 Scope 的兼容入口使用各自默认会话目录；一次性 CLI 任务必须使用独立临时 Scope（如 `direct:cli:<uuid>`），防止并发调用互相覆盖或串入聊天会话。

---

## 二、隔离与共享边界

| 维度 | 按 `user + scope` 隔离 | 按 `user` 共享 |
|------|----------------------|---------------|
| 会话与历史 | 活动 session、历史 session 目录、会话树 | — |
| 执行状态 | Agent runtime 缓存、请求串行队列、`/abort` 范围 | 每用户跨 Scope 合计排队上限（`maxPendingOperationsPerUser`） |
| 工作区与文件 | — | `workspace/`、`workspace/inbox/` |
| 模型与配置 | 当前 session 临时模型/思考等级、runtime model scope | `models.json`、`auth.json`、`settings.json`（含 `--default` 持久默认） |
| 扩展资源 | — | Prompt Templates、Skills、Extensions、`AGENTS.md` |

因此，对话历史不会跨 Scope 泄漏，而用户在私聊完成的认证、个人设置和工作区文件可在群聊或话题中复用。

---

## 三、命令与交互语义

### 3.1 会话命令

| 命令 | Scope 效果 |
|------|-----------|
| `/new` | 仅替换当前 Scope 的活动 session |
| `/resume` | 仅列举并恢复当前 Scope 历史 session，禁止跨 Scope 穿透 |
| `/session` / `/name` | 仅统计或命名当前 Scope 当前 session |
| `/compact` | 仅压缩当前 Scope 上下文 |
| `/fork` / `/clone` / `/tree` | 仅操作当前 Scope 的会话树 |
| `/export` | 导出当前 Scope session 至用户共享工作区 |
| `/import` | 从共享工作区读取 JSONL，仅替换当前 Scope 活动 session |
| `/abort` | 仅中止当前 Scope 的在途请求并清空该 Scope 排队 |

管理员的 `runtime abort <userId>` 与 `runtime invalidate <userId>` 属于用户级运维操作，覆盖该用户全部 Scope。

### 3.2 模型、认证与配置

- `/model`、`/thinking` 默认仅作用于当前 Scope；带 `--default` 时写入用户级持久设置（供其他 Scope 新建/重建 session 读取，不强行改写其他活跃 session）。
- `/provider` 写配置或认证变更后，Backend 必须使该用户全部 Scope 的底层缓存失效以便重载最新配置，但不得合并或交换各 Scope 的 session。
- 富交互渠道的卡片/按钮回调必须恢复原消息的 `ConversationScope`；映射过期或服务重启后必须拒绝并提示过期，不得降级到私聊或默认 Scope。

---

## 四、生命周期约束

- 同一 `user + scope` 必须复用稳定 runtime handle；不同 Scope 持有独立 handle。
- Scope 空闲回收时必须同步清理 runtime 缓存、handle 与 binding，避免大量话题造成内存泄漏。
- 认证输入（`requestSecret` / `requestInput`）仅允许在 `kind === "direct"` 的私聊上下文发起，严禁在 `group` / `thread` 公开会话触发 OAuth 授权链接或设备码。

---

## 五、模块实现

- **飞书群聊/话题与 `replyInThread` 映射**：[飞书渠道实现](../implementations/channel-feishu.md)
- **CLI 独立临时 Scope 映射**：[CLI 渠道实现](../implementations/channel-cli.md)
- **Backend Scope 缓存与目录隔离**：[pi Agent Backend 实现](../implementations/pi-backend.md)、[OpenAI-compatible 参考实现](../implementations/openai-compatible-backend.md)
