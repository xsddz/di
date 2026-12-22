# `@di/core` 核心领域与应用层实现

本文说明 DI 核心编排层（`packages/core/src/{domain,application}/`）如何以纯协议方式消费全部端口、实现多用户身份、命令路由与安全不变量。

---

## 一、消费与暴露的协议

`@di/core` 位于全部协议的交汇点，不依赖任何具体渠道或底层 Agent SDK：

| 方向 | 协议 | 核心角色 |
|------|------|----------|
| 入站（渠道 → Core） | [渠道适配协议](../protocols/channel-adapter.md)、[结构化交互协议](../protocols/interaction.md)、[认证输入控制面](../protocols/secret-input.md)、[会话范围协议](../protocols/conversation-scope.md) | 接收 `IncomingMessage` + `PlatformRequestContext`，返回渠道无关 `OutgoingMessage` |
| 出站（Core → 引擎） | [Agent Backend 协议](../protocols/agent-backend.md) | 通过 `AgentBackend` / `UserAgentRuntime` 与 `capabilities` 驱动对话、Shell、会话、模型与认证 |
| 出站（Core → 供应商） | [Provider Management 协议](../protocols/provider-management.md) | 驱动用户侧 `/provider` 增删改查、协议选择与二次确认提交 |
| 出站（Core → 运维） | [管理与运维协议](../protocols/administration.md) | 经 `AdminService` 统一调用 `GlobalModelCatalog` 与 `RuntimeAdministration` |
| 出站（Core → 空间驱动） | [用户空间与进程间控制协议](../protocols/isolation-and-ipc.md) | `UserSpace` 可选将全部家目录 I/O 委派给 `UserSpaceDriver` |

---

## 二、模块职责映射

| 模块 | 代码位置 | 职责与核心约束 |
|------|----------|----------------|
| **CoreService** | `application/service.ts` | 唯一统一门面：身份解析 → 启用态与初始化守卫 → 附件校验（数量/大小/魔数）→ `/admin` / `!` / `!!` / slash-command / 聊天路由 → 结构化 `handleInteraction()` 分发；`executeAsk()` 使用独立 `cli:<uuid>` Scope 且严格校验 `--model` / `--thinking` |
| **CommandService** | `application/command-service.ts` | 统一斜杠命令解析与执行（会话、模型、思考、`/scoped-models`、`/settings`、`/provider`、`/login`、`/logout`、资源命令）；依据 `capabilities` 裁剪与降级；强制认证与秘密输入仅限私聊（`direct`） |
| **AdminService** | `application/admin-service.ts` | CLI `di admin` 与聊天 `/admin` 共享的唯一管理用例实现；提供 `execute()`（聊天文本）与 `executeTokens()`（CLI 保留空格并报错退出）；禁用/解绑/合并用户时强制先 `abortUser` 再 `invalidateUser` |
| **AuthInput** | `application/auth-input.ts` | 将底层 `BackendAuthPrompt` 适配到渠道 `PlatformRequestContext.requestSecret()` / `requestInput()`，处理单项自动选择、`AbortSignal` 与长度上限（`≤ 1000`） |
| **IdentityService** | `domain/identity/identity-service.ts` | 维护不可变 `userId`、`(platform, channelInstanceId, platformUserId)` 映射与 `osUser` 绑定；跨进程锁 + 深拷贝校验 + 原子持久化 + `stat` 指纹热感知；拒绝 `uid <= 0` 与 `gid <= 0` |
| **UserSpace** | `domain/userspace/user-space.ts` | 维护用户家目录（`.pi/agent/` + `workspace/`）与 Scope 哈希目录；符号链接防逃逸；工作区文件列举跳过 `.git`/`node_modules` 按修改时间排序；注入 `UserSpaceDriver` 时将全部家目录 I/O 与角色模板传输委派给降权执行面 |
| **FileDeliveryService** | `domain/delivery/file-delivery-service.ts` | 工作区文件外发二次确认状态机：每用户最多 5 个并发有效提案，绑定 `userId`、相对路径、大小与 SHA-256，单次消费、短时有效，校验失败不驱逐已有有效 token |
| **MigrationIntegrity** | `domain/migration/migration-integrity.ts` | 为 `di.agent-migration` v1 包提供与系统 locale 无关的规范化 JSON + SHA-256 完整性校验 |

组合根 `PiService`（`infrastructure/pi/pi-service.ts`）负责组装默认 pi 实现（单进程 `none` 或 Linux 多进程 `os-user`）并注入 `CoreService`；替换引擎或编写测试时可直接组装 `CoreService`。

---

## 三、模块边界与测试守护

- **硬性依赖约束**：`packages/core/src/{ports,domain,application}/` 严禁导入 `infrastructure/`、`@earendil-works/*` 或任何渠道 SDK。
- **自动化门禁**：
  - [architecture.test.ts](../../packages/core/test/architecture.test.ts)：静态扫描强制验证全部层间依赖边界；
  - [agent-backend.test.ts](../../packages/core/test/agent-backend.test.ts)：验证 Port 注入、能力门禁、命令路由、交互分发与错误脱敏；
  - [admin-service.test.ts](../../packages/core/test/admin-service.test.ts)、[auth-input.test.ts](../../packages/core/test/auth-input.test.ts)：验证管理用例、身份原子持久化与认证控制面契约。
