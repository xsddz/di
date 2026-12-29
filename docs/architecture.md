# 架构总览

本文说明 DI 的系统定位、分层边界、核心数据模型与配置机制。适用于 `pi 1.10.0`。

---

## 一、定位与原则

DI 是基于 `pi coding agent` 的**多用户 AI 助手服务平台**，核心遵循五条架构原则：

| 原则 | 约束 |
|---|---|
| **协议驱动分层** | `ports/`、`domain/`、`application/` 对 `infrastructure/` 与 `@earendil-works/*` 零依赖；由 `packages/core/test/architecture.test.ts` 强制守护 |
| **单一防腐蚀层** | 全仓所有 `@earendil-works/*` 导入收口在 `packages/core/src/infrastructure/pi/sdk/pi-sdk.ts`，禁止 `as unknown as` 类型逃逸，降低后续升级 `pi` 的改动面 |
| **渠道自闭环** | CLI 与飞书都实现 `PlatformAdapter`：渠道层负责事件接入、流式呈现与交互收集，核心层不感知平台差异 |
| **薄壳入口** | `di` 是唯一可执行入口（支持 Bun 单文件编译），CLI / Daemon / Admin 均直接复用 `@di/core`，无平行业务逻辑 |
| **复用 pi 语义** | 适用于聊天/API 的能力直接调用 pi 公共 SDK，保留原生目录格式与语义；TUI 专属命令不伪造迁移 |

---

## 二、分层结构

```text
di（apps/di · 唯一应用与单文件入口）
├── commands/   setup / service / channel / admin / ask / doctor / info / uninstall / init / daemon / _worker
├── channels/   CliAdapter（进程内）· FeishuAdapter（WS 多实例 + Card 2.0）· ChannelLifecycleManager
├── templates/  内置个人助理模板预设（personal-assistant：SOUL/USER/MEMORY + /soul /remember + soul-memory.js）
├── config/     service.json · 0600 daemon.env · 本机默认 dataDir (~/.config/di/cli.json 或 /etc/di/cli.json)
└── service/    Linux systemd · macOS launchd · LocalControlServer（Unix Socket）

@di/core（packages/core · 平台无关共享核心）
├── ports/      PlatformAdapter · AgentBackend · ProviderManagement · RuntimeAdministration · BrowserPort
├── domain/     IdentityService · UserSpace · FileDeliveryService · MigrationIntegrity
├── application CoreService · CommandService · AdminService · AuthInput
└── infrastructure/
    ├── pi/
    │   ├── sdk/       唯一 @earendil-works/* 防腐蚀适配层
    │   ├── config/    PiConfigService（全局+用户合并）· PiCredentialStore · GlobalProviderProxy
    │   ├── agent/     PiAgentBackend · PiUserAgentRuntime · UserHome 文件工具 · 浏览器工具 · 内置 di-guide 技能
    │   └── worker/    OsUserAgentBackend · runPiWorker（NDJSON RPC）
    ├── browser/       零依赖纯 TS CDP 客户端 · Chromium 探测启动 · 工作区本地 HTML 预览 · 私网守卫
    ├── isolation/     LinuxUserProvisioner（useradd / groupadd / setpriv）
    └── openai-compatible/   非产品化参考 Backend（用于验证 Core 解耦与迁移协议）
```

---

## 三、核心模型

### 1. 身份映射与用户空间

内部不可变 `userId`（如 `u_a1b2c3`）与外部渠道身份解耦，持久化在 `{DATA_DIR}/users.json`（基于文件 stat 指纹自动感知跨进程 CLI 更新）：

- `identities` 以 `(platform, channelInstanceId, platformUserId)` 唯一绑定到 `userId`；
- 飞书成员首次在某个机器人实例中发送 `/init <账号名>` 完成初始化，`accountName` 在该实例内唯一，不直接作为磁盘路径；
- 管理员可通过 `di admin user rename / unbind / merge / bind-os / add-os / enable / disable` 管理用户生命周期；
- 同一用户在不同私聊、群聊与话题下的会话、队列与 `/abort` 按 `user + ConversationScope` 严格隔离，详见 [会话范围协议](./protocols/conversation-scope.md)。

### 2. 两种运行隔离模式

DI 始终保持「家目录即用户的世界边界」（`.pi/agent/` + `workspace/`），并提供两种运行模式：

- **轻量单进程模式（`isolation.mode = "none"`，Linux / macOS 通用）**：
  - 用户家目录位于 `{DATA_DIR}/homes/{userId}/`；
  - `read/edit/write` 限制在当前用户 Home 内（含符号链接越界拦截）；Shell 与 Extension 运行在 daemon 宿主权限下，适用于个人或受信小团队。
- **Linux 系统用户隔离模式（`isolation.mode = "os-user"`，Linux 推荐）**：
  - 每个 DI 用户自动映射为独立、锁定密码的 Linux 系统用户与 `0700` 家目录（默认 `/home/di_<shortId>`）；
  - 控制面 `di daemon` 仅负责渠道通信、身份调度与本地代理；每用户所有 Agent 对话、文件读写、Shell 与 Extension 均运行在经 `setpriv --reuid --regid --clear-groups --no-new-privs` 降权的独立 `di _worker` 子进程中；
  - 全局 API Key 仅由控制面 `GlobalProviderProxy`（`127.0.0.1`）流式注入，永不进入用户进程。详见 [Linux 系统用户隔离实现](./implementations/os-user-isolation.md)。

---

## 四、配置与凭据体系

### 1. 服务配置优先级

```text
代码默认值 → 本机默认目录 (~/.config/di/cli.json 或 /etc/di/cli.json) → {DATA_DIR}/config/service.json
  → {DATA_DIR}/config/daemon.env (0600) → --env-file → 显式进程环境变量 → CLI flags
```

- 非秘密服务策略（并发队列上限、`isolation` 配置、可选 `browser` 配置、飞书多实例列表与角色画像）存放在 `service.json`；
- 飞书凭据只存放在环境变量或 `0600` 权限的 `daemon.env`，绝不写入 `service.json`；
- `di daemon` 收到 `SIGHUP`（`di service reload`）时会重新加载 `daemon.env`（支持新增、修改与删除）并增量对账飞书实例，未变更机器人保持在线不断线。

### 2. 模型与凭据双层合并

- **全局配置**（管理员维护）：`{DATA_DIR}/config/models.json` 与 `0600` 权限 `{DATA_DIR}/config/auth.json`；变更后运行中 daemon 自动热刷新；
- **用户配置**（用户通过 `/provider` 维护）：位于各自家目录 `.pi/agent/`；
- **生效顺序**：用户凭据优先、全局凭据兜底；用户侧操作无法读取或删除全局凭据。

---

## 五、文档真源优先级

完整协议与模块实现映射矩阵见 [文档总导航](./README.md)。如各文档描述存在差异，按以下优先级裁决：

1. 代码与自动化测试（`packages/core/test/`、`apps/di/test/`）
2. 稳定契约（[docs/protocols/](./protocols/README.md)）
3. 权威状态与安全边界（[docs/feature-status.md](./feature-status.md)）
4. 模块实现与操作指南（[docs/implementations/](./README.md#2-实现层docsimplementations--how)、[docs/deployment.md](./deployment.md)、[docs/cli.md](./cli.md)）
