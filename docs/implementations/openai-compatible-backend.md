# OpenAI-compatible Agent Backend 参考实现

本文说明不依赖任何 pi SDK 的第二引擎实现：`OpenAICompatibleAgentBackend`（`packages/core/src/infrastructure/openai-compatible/openai-compatible-agent-backend.ts`）。它用于证明 DI 核心协议可由独立后端满足，当前仅作架构参考验证，不作为产品部署入口开放。

---

## 一、实现的协议与能力声明

- [Agent Backend 协议](../protocols/agent-backend.md)（核心对话、持久化 Session、模型选择、Conversation Scope）
- `AgentDataMigration`（`di.agent-migration` v1 线性会话双向迁移）

| 能力 | 声明状态 | 实现说明 |
|------|----------|----------|
| HTTP/SSE 对话 | `true` | 直接调用 `/chat/completions`，完整正文快照，支持尾帧补齐与超时/取消分类 |
| `abort` 与排队取消 | `true` | 每 Scope 独立 `AbortController` 与队列 generation |
| `ConversationScope` | `true` | `{agentDir}/backends/openai-compatible/sessions/{scope-kind-hash-or-default}/` |
| 持久 Session + `new` / `resume` / `name` / `stats` | `true` | 自有 JSON 格式 + `.active-session.json` 指针（`0600` 原子写入），支持 `ephemeral` 与 `freshSession` |
| 模型列表与切换 | `true` | 部署时显式模型目录，模型移除时自动回落 |
| 图片输入 | `true` | OpenAI-compatible `image_url` data URL |
| 树 / 分叉 / 克隆 / 压缩 / 导入导出 / OAuth / 设置 / 资源命令 | `false` | 显式声明不支持，Core 自动隐藏或降级，绝不伪造 |

---

## 二、共享 Conformance 与迁移验证

与 `PiAgentBackend` 共同运行于同一测试套件（[openai-compatible-backend.test.ts](../../packages/core/test/openai-compatible-backend.test.ts)、[pi-agent-integration.test.ts](../../packages/core/test/pi-agent-integration.test.ts)）：

1. `runBasicBackendConformance()`：身份、handle、Scope、unsupported 错误、`dispose()` 后全部方法返回 `runtime.invalidated`、幂等 `shutdown()`；
2. `runCoreBackendConformance()`：基于本地 HTTP/SSE Mock 端点的流式快照、持久 Session、新建/恢复/命名、模型切换与 Scope 历史隔离；
3. **双向线性迁移（pi ↔ OpenAI-compatible）**：导出带 SHA-256 完整性校验的 `di.agent-migration` v1 包，支持 preflight 告警与批量导入失败回滚；仅迁移活动分支用户/助手文本、名称、模型引用与时间，不迁移凭据、工具结果、图片/思考块、分支树或 Extension 状态。

---

## 三、模块边界

- 零 `@earendil-works/*` 与渠道 SDK 依赖；
- 不接入 `service.json`、CLI/Daemon flags 或 `ProviderManagement`，测试与开发代码可通过 `CoreService` 显式注入。
