# DI 文档导航（协议驱动）

DI 是一个**以协议为核心边界**设计的多用户 AI 助手服务平台。本目录按 **协议（What）→ 模块实现（How）→ 运维使用 → 演进草案** 四层组织：任何模块都先对照 `protocols/` 理解稳定契约，再进入 `implementations/` 查看具体映射与边界约束。

---

## 一、先读全景

- [架构总览](./architecture.md) — 系统定位、五条架构原则、分层依赖规则与配置体系
- [功能与安全边界矩阵](./feature-status.md) — 已实现、部分实现与长期演进范围

---

## 二、协议 ↔ 模块实现矩阵

| 稳定协议（`docs/protocols/`） | 定义的边界 | 代码真源 | 对应实现（`docs/implementations/`） |
|---|---|---|---|
| [渠道适配协议](./protocols/channel-adapter.md) | `PlatformAdapter` 入站/出站/流式/媒体/能力声明 | `packages/core/src/ports/platform/types.ts` | [飞书渠道](./implementations/channel-feishu.md) · [CLI 渠道](./implementations/channel-cli.md) · 消费方：[`@di/core`](./implementations/core.md) |
| [结构化交互协议](./protocols/interaction.md) | 6 类渠道无关控件 + 全量 Action 目录 + 幂等/权限 | `packages/core/src/ports/platform/types.ts`、`CoreService` | [飞书渠道](./implementations/channel-feishu.md) · [CLI 渠道](./implementations/channel-cli.md) · 分发方：[`@di/core`](./implementations/core.md) |
| [认证输入控制面](./protocols/secret-input.md) | `requestSecret` / `requestInput` 独立临时输入面 | `PlatformRequestContext`、`AuthInput` | [飞书渠道](./implementations/channel-feishu.md) · [CLI 渠道](./implementations/channel-cli.md) · 适配方：[`@di/core`](./implementations/core.md) |
| [会话范围协议](./protocols/conversation-scope.md) | `userId + ConversationScope` 隔离/共享与命令语义 | `ConversationScope`、`UserSpace` | [飞书渠道](./implementations/channel-feishu.md) · [CLI 渠道](./implementations/channel-cli.md) · [pi 后端](./implementations/pi-backend.md) · [OpenAI 参考后端](./implementations/openai-compatible-backend.md) |
| [Agent Backend 协议](./protocols/agent-backend.md) | `AgentBackend` / `UserAgentRuntime` / Conformance / Migration | `packages/core/src/ports/agent/` | [pi 后端](./implementations/pi-backend.md) · [Linux `os-user` 隔离](./implementations/os-user-isolation.md) · [OpenAI 参考后端](./implementations/openai-compatible-backend.md) |
| [Provider Management 协议](./protocols/provider-management.md) | 用户级自定义/覆盖供应商与安全模型发现 | `packages/core/src/ports/provider/` | [pi 后端](./implementations/pi-backend.md) · [Linux `os-user` 隔离](./implementations/os-user-isolation.md) |
| [管理与运维协议](./protocols/administration.md) | `GlobalModelCatalog` + `RuntimeAdministration` | `packages/core/src/ports/administration/` | [pi 后端](./implementations/pi-backend.md) · [Linux `os-user` 隔离](./implementations/os-user-isolation.md) · 消费方：[`@di/core`](./implementations/core.md) |
| [用户空间与进程间控制协议](./protocols/isolation-and-ipc.md) | `UserSpaceDriver` + Worker NDJSON RPC + LocalControl IPC | `user-space.ts`、`worker-protocol.ts`、`local-control.ts` | [Linux `os-user` 隔离](./implementations/os-user-isolation.md) · [CLI 渠道](./implementations/channel-cli.md) · 消费方：[`@di/core`](./implementations/core.md) |
| [Browser 能力协议](./protocols/browser.md) | `BrowserPort` 网页交互、工作区本地 HTML 预览、截图与隔离边界 | `packages/core/src/ports/browser/browser.ts` | [浏览器 CDP 引擎](./implementations/browser-cdp.md) · [pi 后端](./implementations/pi-backend.md) · [Linux `os-user` 隔离](./implementations/os-user-isolation.md) |

> 协议编写规范、设计原则与版本演进规则见 [协议目录总览](./protocols/README.md)。

---

## 三、目录一览

### 1. 协议层（`docs/protocols/` · What）

仅定义契约、数据结构、错误分类与安全不变量，零具体渠道或底层 SDK 细节：

- [protocols/README.md](./protocols/README.md) · [channel-adapter.md](./protocols/channel-adapter.md) · [interaction.md](./protocols/interaction.md) · [secret-input.md](./protocols/secret-input.md) · [conversation-scope.md](./protocols/conversation-scope.md) · [agent-backend.md](./protocols/agent-backend.md) · [provider-management.md](./protocols/provider-management.md) · [administration.md](./protocols/administration.md) · [isolation-and-ipc.md](./protocols/isolation-and-ipc.md) · [browser.md](./protocols/browser.md)

### 2. 实现层（`docs/implementations/` · How）

每个真实模块对应一篇，统一记录「实现的协议 → 关键映射 → 模块边界与测试守护」：

- [`core.md`](./implementations/core.md) — `@di/core` 领域与应用编排层
- [`pi-backend.md`](./implementations/pi-backend.md) — 默认 `pi 1.10.0` 引擎、防腐蚀层与升级清单
- [`openai-compatible-backend.md`](./implementations/openai-compatible-backend.md) — 非 pi 参考验证实现与双向迁移
- [`os-user-isolation.md`](./implementations/os-user-isolation.md) — Linux 系统用户隔离、降权 Worker 与零密钥反代
- [`browser-cdp.md`](./implementations/browser-cdp.md) — 零依赖纯 TS CDP 浏览器引擎、工作区本地 HTML 预览与 Pi 工具适配
- [`channel-feishu.md`](./implementations/channel-feishu.md) — 飞书多机器人长连接与 Card 2.0 适配实现
- [`channel-cli.md`](./implementations/channel-cli.md) — 本地终端 `CliAdapter` 与 `di ask` 实现

### 3. 使用、运维与参考

- [用户使用指南](./user-guide.md) — 面向日常聊天用户：飞书上手、常用命令、人格（Soul）与长期记忆定制、原生 `pi` 扩展
- [部署与管理员指南](./deployment.md) — 面向管理员与运维：一键安装、飞书配置、模型与模板治理、成员与 `os-user` 权限管理、备份迁移及排障
- [CLI 使用指南](./cli.md) — `di` 全部子命令与 `di ask` 参数说明
- [配置样例](./service-config.example.json) — `service.json` 字段参考

### 4. 演进草案（`docs/proposals/` · 未实现）

- [多渠道统一用户工作台](./proposals/multi-channel-workspace.md) — Gateway API、Web 与 App 共用同一用户空间的演进设计

---

## 四、真源裁决优先级

1. **代码与自动化测试**（`packages/core/test/`、`apps/di/test/`）
2. **协议层**（`docs/protocols/`）
3. **能力状态与安全边界**（[feature-status.md](./feature-status.md)）
4. **模块实现与运维指南**（`docs/implementations/`、`docs/deployment.md`、`docs/cli.md`）
