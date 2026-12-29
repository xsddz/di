# 协议文档（What：稳定契约）

本目录是 DI 系统的**第一性真源**：定义各模块之间交互的稳定契约、数据结构、生命周期、错误分类与安全边界。

协议只描述「系统需要什么能力与不变量」，**不包含**任何具体渠道（飞书 / CLI）或底层引擎（pi / OpenAI）的实现细节。各模块如何实现这些协议，详见 [模块实现目录](../README.md#二协议--模块实现矩阵)。

## 协议全景图

```text
  外部渠道（飞书 / CLI / 未来 Web·Slack）
        │
        │  PlatformAdapter · Interaction · SecretInput · ConversationScope
        │  (本地 CLI 经 LocalControl IPC 接入同一控制面)
        ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │                 @di/core（只依赖 ports/，零具体实现依赖）              │
  │         CoreService · CommandService · AdminService · Domain        │
  └─────────┬──────────────────┬───────────────────────┬────────────────┘
            │                  │                       │
            │ AgentBackend     │ ProviderManagement    │ Administration / Browser
            │ (+ Migration)    │                       │ (ModelCatalog · Runtime · BrowserPort)
            ▼                  ▼                       ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │       基础设施实现层（Pi 单进程 / OsUser 多进程隔离 / 参考实现）        │
  │   (os-user 模式经 UserSpaceDriver + Worker NDJSON RPC 跨越 UID 边界) │
  └─────────────────────────────────────────────────────────────────────┘
```

## 协议目录

| 协议 | 方向 | 状态 | 代码真源 |
|------|------|------|----------|
| [渠道适配协议](./channel-adapter.md) | 渠道 Adapter ↔ Core | v1 · 已实现 | `packages/core/src/ports/platform/types.ts` |
| [结构化交互协议](./interaction.md) | 渠道控件 ↔ Core Action | v1 · 已实现 | `packages/core/src/ports/platform/types.ts`、`CoreService.handleInteraction()` |
| [认证输入控制面](./secret-input.md) | Core 认证 Prompt ↔ 渠道临时控制面 | v1 · 已实现 | `PlatformRequestContext.requestSecret()` / `requestInput()` |
| [会话范围协议](./conversation-scope.md) | 渠道 → Core → Agent Backend | v1 · 已实现 | `ConversationScope`、`UserSpace` |
| [Agent Backend 协议](./agent-backend.md) | Core ↔ Agent 引擎 | v1 · 已实现 | `packages/core/src/ports/agent/` |
| [Provider Management 协议](./provider-management.md) | Core ↔ 用户供应商配置 | v1 · 已实现 | `packages/core/src/ports/provider/provider-management.ts` |
| [管理与运维协议](./administration.md) | AdminService ↔ 全局模型目录 / Runtime 运维 | v1 · 已实现 | `packages/core/src/ports/administration/` |
| [用户空间与进程间控制协议](./isolation-and-ipc.md) | 控制面 ↔ 隔离 Worker / 本地 CLI | v1 · 已实现 | `UserSpaceDriver`、`worker-protocol.ts`、`local-control.ts` |
| [Browser 能力协议](./browser.md) | Agent 引擎 ↔ 可选浏览器引擎 | v1 · 已实现 | `packages/core/src/ports/browser/browser.ts` |

## 规范用语

- **必须**：协议符合性要求，违反即不兼容。
- **应该**：推荐行为；偏离时需要记录原因与降级方式。
- **可以**：可选能力，必须通过 `capabilities` 显式声明。

## 协议驱动设计原则

1. **先契约、后实现**：跨模块协作必须通过显式端口/线协议，禁止跨层访问具体类或底层 SDK。
2. **协议纯净性**：跨边界数据必须转换为 DI 稳定类型；不得泄漏 SDK 客户端、回调对象、平台资源 key 或宿主机任意路径。
3. **能力驱动降级**：可选能力通过 `capabilities` 声明，调用方按能力裁剪或降级，禁止按实现 ID 写特例。
4. **副作用闭环**：删除、外发、导入、权限变更必须定义确认、幂等、归属校验与失败回滚语义。
5. **一致性门禁**：架构边界由 `packages/core/test/architecture.test.ts` 守护，Backend 替换须通过共享 Conformance 测试套件。
6. **关注点分离**：协议演进与底层依赖升级（如升级 `pi` 或飞书 SDK）分属两类独立评审。
