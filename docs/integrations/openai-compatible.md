# OpenAI-compatible Agent Backend 集成

本文记录不依赖 pi SDK 的 Agent Backend 参考验证实现：`OpenAICompatibleAgentBackend`。稳定行为以 [Agent Backend 协议](../protocols/agent-backend.md)为准。

## 一、定位

该 Backend 直接连接 OpenAI Chat Completions 兼容的 HTTP/SSE 服务，用于验证 Core 解耦、共享 conformance 和 Session 迁移边界。它不是 Echo/Fake，但当前仅作为架构完整性参考实现，不是 DI 产品开放的可选 Backend。

代码位置：

```text
packages/core/src/infrastructure/openai-compatible/openai-compatible-agent-backend.ts
```

默认且唯一的产品 Backend 仍是 `PiService → PiAgentBackend`。参考实现不接入 service.json、daemon/CLI flags、用户命令、管理员选择、Provider Management 或正式 Secret Store 配置；现阶段不作为部署入口维护。测试与开发代码可显式注入 `CoreService`，Provider 和凭据格式不会与 pi 配置体系混用。

## 二、验证范围

| 能力 | 状态 | 实现 |
|------|------|------|
| HTTP/SSE 对话 | ✅ | `/chat/completions`，完整正文快照 |
| abort 与排队取消 | ✅ | 每 Scope AbortController 与 generation |
| Conversation Scope | ✅ | `user + direct/group/thread hash` |
| 持久 Session | ✅ | Backend 自有 JSON 格式，不使用 pi JSONL |
| new/resume/name/stats | ✅ | 当前核心 Session 生命周期 |
| 模型列表与切换 | ✅ | 部署时显式模型目录 |
|图片输入 | ✅ | data URL 形式的 OpenAI-compatible image_url |
|凭据解析 | ✅ | 测试/参考组合可传静态 key 或按 userId resolver；不写入 Session，不构成产品认证入口 |
| tree/fork/clone/compact/import/export | 未声明 | capability=false，Core 隐藏或明确降级 |
| OAuth、设置、Prompt/Skill/Extension | 未声明 | capability=false；不伪造 pi 能力 |

Session 位于：

```text
{agentDir}/backends/openai-compatible/sessions/{scope-kind-hash-or-default}/
```

原始 Scope ID 不写入目录。

## 三、符合性

`PiAgentBackend` 与 `OpenAICompatibleAgentBackend` 共同运行：

- `runBasicBackendConformance()`：handle、Scope、unsupported、dispose/shutdown；
- `runCoreBackendConformance()`：真实流式、持久 Session、新建/恢复/命名、模型切换和 Scope 历史隔离。

测试使用本地 HTTP/SSE endpoint，不依赖商业模型凭据。该实现通过测试只证明协议可由非 pi 实现满足，不代表产品承诺开放、支持或长期兼容任意 OpenAI-compatible 服务。

## 四、迁移

两个 Backend 均实现 `AgentDataMigration`：

- 导出稳定 `di.agent-migration` v1；
- 用于发现传输或存储损坏的 SHA-256 完整性校验（不是身份签名）；
- preflight 校验格式、用户、Scope、消息和模型兼容性；
- 批量导入失败时清理本批已创建 Session；
- 支持 pi ↔ OpenAI-compatible 双向迁移。

迁移范围仅包括：

- 当前活动分支中的用户/助手文本；
- Session 名称；
- 模型引用；
- 消息和 Session 时间。

不迁移：

- API Key、OAuth Token 和 Provider 配置；
- 工具结果与工具内部状态；
- 图片、思考块和 Extension 私有状态；
- pi 分支树、compaction 和 branch summary 的专属结构。

目标 Backend 缺少源模型时，preflight 返回 warning 并使用目标默认模型。调用方必须明确提供同一 `userId + ConversationScope`，不能修改迁移包后重绑到其他用户或 Scope。
