# 协议文档

本目录定义 DI 核心与可替换实现之间的稳定契约。协议描述平台需要的行为、数据、生命周期、错误和安全边界，不以某个 SDK 的类名或文件格式为中心。

## 协议地图

```text
外部渠道                         DI Core                         Agent 引擎
Feishu / Slack / API  ── PlatformAdapter ──> Service/Commands ── AgentBackend ──> pi / future backend
                                  │
                                  └── Interaction Protocol
```

| 协议 | 方向 | 状态 | 代码真源 |
|------|------|------|----------|
| [渠道适配协议](./channel-adapter.md) | 外部渠道 ↔ Core | v1，已实现 | `packages/core/src/ports/platform/types.ts` |
| [交互协议](./interaction.md) | 渠道控件 → Core action | v1，已实现 | `PiService.handleInteraction()` 与 `OutgoingMessage.interaction` |
| [认证输入协议](./secret-input.md) | Core 认证 prompt ↔ 渠道临时控制面 | v1，飞书 password/select/text/manual code 已实现 | `PlatformRequestContext.requestSecret()` / `requestInput()` |
| [Agent Backend 协议](./agent-backend.md) | Core ↔ Agent 引擎 | v1，默认 pi 实现、非 pi 参考验证实现、基础/核心 conformance 与会话迁移已实现 | `packages/core/src/ports/agent/` |
| [Provider Management 协议](./provider-management.md) | Core ↔ 供应商配置实现 | v1 草案，Port、pi 实现与基础结构测试已实现 | `packages/core/src/ports/provider/` |
| [Runtime Administration 协议](./runtime-administration.md) | AdminService ↔ Agent 运维实现 | v1 草案，pi 实现与管理员命令已接入 | `packages/core/src/ports/administration/runtime-administration.ts` |

当前 pi 映射、耦合点和升级评估见 [pi 集成映射](../integrations/pi.md)，非 pi 参考验证实现见 [OpenAI-compatible Backend](../integrations/openai-compatible.md)。Conversation Scope 的机制、隔离边界和命令效果见 [Conversation Scope](../concepts/conversation-scope.md)。

## 规范用语

- **必须**：协议符合性要求，违反即不兼容。
- **应该**：推荐行为；偏离时需要记录原因和降级方式。
- **可以**：实现可选能力，需要通过 capability 声明。

## 设计原则

1. 协议表达 DI 的业务需求，不镜像某个实现的 API。
2. 数据跨边界前转换为 DI 稳定类型；不得泄漏 SDK 客户端、回调对象、平台资源 key 或任意服务器路径。
3. 可选能力必须显式声明，Core 不根据实现名称猜测能力。
4. 有副作用的操作必须定义确认、幂等、权限和失败语义。
5. 替换实现前必须通过同一组协议符合性测试。
6. 协议与实现映射分离：协议变更和 pi 升级是两类不同评审。
