# Runtime Administration 协议

本文定义管理员对 Agent runtime 的稳定运维控制面。它独立于用户 `UserAgentRuntime`，不暴露 pi 的 `AgentSessionRuntime`、队列 Promise 或缓存对象。

```ts
interface RuntimeAdministration {
  listActiveRuntimes(): Promise<ActiveRuntimeInfo[]>;
  abortUser(userId: string): Promise<RuntimeAbortInfo>;
  invalidateUser(userId: string): Promise<boolean>;
}
```

- `listActiveRuntimes()` 只返回内部 user ID、活动操作、是否存在排队任务、缓存状态和最后访问时间；不得返回 prompt、凭据或渠道身份。
- `abortUser()` 必须立即中止当前生成/压缩，并使尚未开始的旧队列请求失效。
- `invalidateUser()` 必须使已发放的用户 runtime handle 失效，并释放底层缓存；后续请求可按最新配置重建。
- 禁用用户时，Application 先持久化用户状态，再执行 abort 与 invalidate；Core 在家目录和 Agent runtime 操作前拒绝禁用用户。
- Backend 不支持本协议时，AdminService 必须明确报不支持，不得向下转型或根据 backend ID 写特例。
