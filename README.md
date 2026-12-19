# DI

基于 [pi coding agent 1.10.0](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 构建的多用户 AI 助手服务平台。

DI 将身份、用户空间、Conversation Scope、Agent Backend 和渠道协议集中在共享 Core 中。当前产品 Backend 是 pi；`di` 是唯一执行入口，通过子命令提供初始化、自检、多机器人渠道管理、一次性 CLI、daemon、全局管理与用户操作。

## 特性

- 每用户独立 Home、模型配置、认证、Settings、资源和 Session；
- 私聊、群聊和话题按 `user + ConversationScope` 隔离 runtime、历史、队列和 abort；
- 复用 pi 的模型、思考、会话树、压缩、认证、Prompt Template、Skill 和 Extension 能力；
- pi 标准 Agent 工具和 `settings.json.defaultTools` 配置（含 `+name` / `-name` 修饰符）；
- `!command` 与 `!!command` 直接 Shell 语义；
- 独立单机运维闭环：`scripts/install.sh` 一键安装、`di setup` 一体化交互向导、`di service` 系统服务托管、`di channel feishu` 多机器人管理、`di doctor --probe` 与 `SIGHUP` 增量热重载；
- Linux 可选系统用户隔离模式（`isolation.mode = "os-user"`）：每个 DI 用户自动映射独立 Linux 账号与 `0700` 家目录（`/home/di_<shortId>`），降权 `di _worker` 按真实 UID/GID 运行完整 pi/Shell/Extension，控制面本地流式代理注入全局 API Key（零密钥进入用户进程），并支持 `di admin user bind-os` 绑定既有宿主机账号；
- CLI 一次性调用、stdin、JSON、附件和 TTY 认证续接；
- 飞书多应用实例 WebSocket（支持飞书 / Lark 域名）、Card 2.0、流式更新、群聊/话题、角色画像（专属默认模型/系统提示词/工具集/模板目录）、认证表单和附件收发；
- 稳定的 PlatformAdapter、AgentBackend、Provider Management 和 Runtime Administration 协议；
- 非 pi 参考 Backend、共享 Conformance 和有界 Session 迁移，用于验证 Core 解耦，不作为产品 Backend 开放。

完整支持范围与风险边界见 [功能状态矩阵](./docs/feature-status.md)。

## 架构

```text
                 di (single executable)
          ┌──────────────┴──────────────┐
       ask/CLI                      daemon/channels
          │                              │
          └──────── PlatformAdapter ─────┘
                         │
                         ▼
                  @di/core application
                         │
              ports / domain boundaries
                         │
                         ▼
                pi infrastructure (default)
```

CLI 和飞书都实现 `PlatformAdapter`，由同一个 `apps/di` 入口按子命令选择生命周期：

- `di ask` 在同一进程中组合 Core，执行一次请求后退出；
- `di daemon` 常驻并负责启停、连接和关闭远程 Adapter；
- CLI Adapter 与飞书 Adapter 同属 `apps/di/src/channels/`，但互不依赖。

## 项目结构

```text
.
├── apps/
│   └── di/                          # 唯一应用与可执行入口
│       ├── src/main.ts              # di 命令入口
│       ├── src/commands/            # setup/init/doctor/channel/service/ask/daemon/admin/user
│       ├── src/config/              # service.json、daemon.env 与本机默认 dataDir 解析
│       ├── src/service/             # Linux systemd 与 macOS launchd 托管实现
│       └── src/channels/            # CLI 与飞书 PlatformAdapter、多实例生命周期管理
├── packages/
│   └── core/
│       ├── src/application/         # 用例编排与命令服务
│       ├── src/domain/              # 身份、用户空间、文件交付等业务规则
│       ├── src/ports/               # Agent、平台、Provider、管理稳定协议
│       └── src/infrastructure/
│           ├── pi/                  # 默认 pi Backend、配置与 Provider 映射
│           │   └── sdk/             # 全仓唯一 @earendil-works/* 防腐蚀适配层
│           └── openai-compatible/   # 非产品化参考验证 Backend
├── docs/
│   ├── concepts/                    # 当前机制说明
│   ├── guides/                      # 当前操作指南
│   ├── protocols/                   # 稳定协议
│   ├── integrations/                # 基础设施集成映射
│   └── design/                      # 历史研究与未来设计参考
└── data/                             # 默认运行数据目录，不参与源码清理
```

依赖规则：

- `application/`、`domain/`、`ports/` 不得依赖 `infrastructure/` 或 pi 包；
- 所有 `@earendil-works/*` 导入限定在 `packages/core/src/infrastructure/pi/sdk/` 单一适配层，且禁止 `as unknown as` 绕过类型检查；
- 入口应用依赖 `@di/core`，Core 不反向依赖任何渠道。

架构测试会自动检查这些规则。

## 环境要求

- Node.js `24.13.x`
- pnpm `10.28.2`

版本由 `package.json#packageManager`、`.node-version`、`.nvmrc` 和 `.npmrc` 固定。

```bash
corepack enable
node --version       # v24.13.x
pnpm --version       # 10.28.2
pnpm install --frozen-lockfile
```

## 快速开始

### CLI

CLI 直接导入 Core，不需要启动 daemon。

```bash
pnpm dev user
pnpm dev ask "你好"
printf '总结这段内容' | pnpm dev ask
pnpm dev ask --no-session "一次性任务"
pnpm dev ask --json /help
pnpm dev ask --file ./report.pdf "总结附件"
pnpm dev ask '!pwd'
pnpm dev admin user list
```

更多参数和一次性 Session 语义见 [CLI 操作指南](./docs/guides/cli-one-shot.md)。用户命令可通过：

```bash
pnpm dev ask /help
```

查看。

### 独立部署与飞书 daemon

#### 方式一：目标机器一键安装与配置（推荐）

在 Linux（`x64` / `arm64`）或 macOS（`arm64`）目标机器上执行一条命令，即可自动下载校验单文件二进制，并进入 `di setup` 一体化问答向导（依次完成目录初始化、模型配置、飞书凭据实测、自检与后台开机自启服务安装）：

```bash
curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh
```

安装完成后，`di setup` 会自动记住本机默认数据目录，日常运维无需再反复指定 `--data-dir`：

```bash
di service status          # 查看后台服务状态（Linux 同样支持 systemctl status di）
di service logs -f         # 实时查看日志
di service reload          # 增删机器人后增量热重载（在线对话不断线）
di channel feishu add      # 交互式新增更多角色机器人
di setup                   # 随时重跑向导修改配置（不破坏已有数据）
```

> 再次运行同一条 `curl ... | sh` 命令会自动升级二进制并平滑重启后台服务。

#### 方式二：分步命令 / 开发态启动

```bash
# 1. 初始化数据目录并记住本机默认目录
pnpm dev init --data-dir ./data --save-default

# 2. 配置全局模型与 API Key（内置供应商或自定义兼容中转二选一/并存）
pnpm dev admin auth set anthropic
pnpm dev admin model default anthropic/claude-sonnet-4-5
# 或添加自定义中转：
# pnpm dev admin provider add my-proxy https://api.example.com/v1 --models gpt-4o
# pnpm dev admin auth set my-proxy
# pnpm dev admin model default my-proxy/gpt-4o

# 3. 录入飞书凭据并联网校验（自动写入 0600 权限 data/config/daemon.env）
pnpm dev channel feishu auth default --verify
# 如需添加更多机器人（支持交互式向导、专属默认模型、角色提示词和工具集）：
# pnpm dev channel feishu add research --group-mode mention --description "研发助手"

# 4. 部署自检并启动飞书守护进程（支持前台运行或 di service install 后台托管）
pnpm dev doctor --probe
pnpm dev daemon
```

完整的单文件独立部署、离线安装、`systemd` / `launchd` 托管与飞书接入步骤见 [独立部署指南](./docs/guides/standalone-deployment.md)。

飞书使用官方 SDK WebSocket 长连接，不需要公网回调 URL。一个 daemon 可连接多个命名飞书应用实例；每个实例在 `service.json` 中配置策略（含 `domain: "feishu" | "lark"`）和凭据环境变量名，秘密仍只放环境变量或受保护的 `--env-file`。模板中的 `default` 实例不是代码内置的特殊名称，可以改名、删除或与其他自定义实例并存，完整格式见 [`docs/service-config.example.json`](./docs/service-config.example.json)。飞书成员首次使用某个应用实例时发送 `/init <账号名称>` 完成初始化；同一成员在不同应用实例中默认拥有不同的内部用户和完整 Home。物理目录仍使用不可变 `userId`，账号名称不直接作为磁盘路径。

飞书应用需要启用机器人能力、订阅 `im.message.receive_v1`，并为交互卡片启用 `card.action.trigger`。完整渠道行为与配置见：

- [平台总览](./docs/overview.md)
- [PlatformAdapter 协议](./docs/protocols/channel-adapter.md)
- [功能状态矩阵](./docs/feature-status.md)

## 配置

默认数据目录是当前进程工作目录下的：

```text
./data
```

可通过 `--data-dir`、`PI_SERVICE_DATA_DIR` 或 `di setup` / `di init --save-default` 保存的本机默认配置（`~/.config/di/cli.json`）指定数据目录。通用运行项的配置优先级为：

```text
代码默认值 → 本机默认目录 (~/.config/di/cli.json) → service.json → {DATA_DIR}/config/daemon.env → --env-file → 显式进程环境变量 → 当前进程 CLI flags
```

飞书实例的 `enabled`、`domain`、`groupMode`、`replyInThread`、角色画像（`defaultModel` / `systemPrompt` / `defaultTools` / `templateDir`）和凭据环境变量名称只在 `service.json` 中配置。

非秘密服务配置与受保护凭据文件：

```text
{DATA_DIR}/config/service.json
{DATA_DIR}/config/daemon.env   # 0600 权限，自动加载，仅存放渠道/模型凭据环境变量
```

示例见 [`docs/service-config.example.json`](./docs/service-config.example.json)。模板中的 `default` 实例默认启用，缺少对应凭据时 daemon 会明确报错；其他自定义实例仍按各自的 `enabled` 配置决定是否启动。远程渠道凭据只从环境变量或受保护的 `daemon.env` / `--env-file` 读取，绝不写入 `service.json`。

用户数据结构：

```text
{DATA_DIR}/
├── config/
│   ├── service.json
│   ├── daemon.env
│   ├── models.json
│   └── auth.json
└── homes/{userId}/
    ├── .pi/agent/                    # 用户认证、模型、设置、Session 与资源
    └── workspace/                    # 默认 cwd、项目和附件 inbox
```

pi 工具未配置时保持标准 `read/bash/edit/write`。用户可在自己的 `.pi/agent/settings.json` 中使用 `defaultTools` 选择 `read`、`bash`、`powershell`、`edit`、`write`、`grep`、`find` 和 `ls`（或使用 `+name` / `-name` 增量调整）。

## 当前信任边界

DI 提供两种运行隔离模式（在 `service.json` 中通过 `isolation.mode` 选择）：

- **默认轻量单进程模式（`isolation.mode = "none"`，Linux/macOS 通用）**：
  - `read/edit/write` 可访问当前用户完整 Home，阻止归一化后或通过符号链接逃到 Home 外；
  - Agent Shell、`!command`、`!!command` 和 Extension 使用共享 daemon 的宿主权限与网络，适用于受信个人或受信小团队；
- **Linux 系统用户隔离模式（`isolation.mode = "os-user"`，Linux 专用）**：
  - 每个 DI 用户自动拥有独立 Linux 系统账号与 `0700` 家目录（`/home/di_<shortId>`），其 `pi` runtime、Shell、Extension 与文件 I/O 均在 `setpriv --reuid --regid --clear-groups --no-new-privs` 降权后的独立 `di _worker` 子进程中执行；
  - 跨用户文件与控制面凭据（`daemon.env`、全局 `auth.json`、`users.json`）受 Linux 内核权限保护；全局模型 API Key 仅经控制面本地代理 `GlobalProviderProxy` 注入，永不暴露给用户进程；
  - 仍共享宿主机内核、网络与 `/tmp`，面向公网不可信陌生人的强多租户场景仍需容器/微虚拟机沙箱。

文件外发确认、认证输入控制面、管理员权限、Conversation Scope 和附件限制在两种模式下均作为产品规则保留。安全模型与漏洞报告方式见 [SECURITY.md](./SECURITY.md)，详细架构见 [Linux 系统用户隔离设计](./docs/design/06-linux-os-user-isolation.md) 与 [功能状态矩阵第五章](./docs/feature-status.md#五安全边界与专项)。

## 构建单文件可执行程序

项目使用固定的 Bun 开发依赖编译唯一入口，无需全局安装 Bun：

```bash
pnpm build:binary
./dist/di --help
./dist/di ask /help
./dist/di daemon
```

当前单文件已验证 `init`、全局 `admin`、多机器人 `channel feishu`、`doctor`、CLI、直接 Shell，以及从用户 Home 动态加载外部 TypeScript Extension。目标平台产物应在对应平台或 CI Runner 上构建。

## 开发与验证

```bash
pnpm clean
pnpm build
pnpm typecheck
pnpm test
pnpm test:binary
```

`pnpm clean` 只清理构建产物，不删除 `data/` 中的运行数据。

## 文档

| 文档 | 内容 |
|------|------|
| [docs/overview.md](./docs/overview.md) | 产品定位、架构和文档导航 |
| [docs/feature-status.md](./docs/feature-status.md) | 权威能力、状态、边界与安全风险矩阵 |
| [docs/concepts/conversation-scope.md](./docs/concepts/conversation-scope.md) | 私聊、群聊和话题的隔离机制 |
| [docs/guides/standalone-deployment.md](./docs/guides/standalone-deployment.md) | 目标机器单文件部署、模型配置、飞书接入与守护进程模板 |
| [docs/guides/cli-one-shot.md](./docs/guides/cli-one-shot.md) | CLI 一次性任务指南 |
| [docs/protocols/](./docs/protocols/README.md) | Platform、Agent、Provider 和管理协议 |
| [docs/integrations/pi.md](./docs/integrations/pi.md) | pi 1.10.0 公共 API 映射、单一防腐蚀适配层与升级流程 |
| [SECURITY.md](./SECURITY.md) | 当前信任边界、凭据安全约定与漏洞报告方式 |
| [docs/design/](./docs/design/README.md) | 历史研究和未来设计参考 |

事实优先级为：代码与自动化测试 → `docs/protocols/` → `docs/feature-status.md` → integrations/overview → design。
