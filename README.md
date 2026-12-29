<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/di-icon.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/di-icon-light.svg">
  <img src="./assets/di-icon.svg" alt="di" width="108" height="108" />
</picture>

<p><strong>轻量级多用户 AI 助手服务平台</strong></p>

<p>
  基于 <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent">pi coding agent</a> · 单文件独立部署 · Linux 原生用户隔离 · 飞书多机器人与本地 CLI
</p>

<p>
  <a href="https://github.com/xsddz/di/actions/workflows/ci.yml"><img src="https://github.com/xsddz/di/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/xsddz/di/releases"><img src="https://img.shields.io/github/v/release/xsddz/di?label=release&color=d97706" alt="Release" /></a>
  <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent"><img src="https://img.shields.io/badge/pi_coding_agent-1.10.0-2d2622" alt="pi coding agent 1.10.0" /></a>
  <img src="https://img.shields.io/badge/platform-Linux%20x64%2Farm64%20%7C%20macOS%20arm64-6b5e54" alt="Platforms" />
</p>

<p>
  <a href="#为什么选择-di">为什么选择 di</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#核心特性">核心特性</a> ·
  <a href="#信任边界">信任边界</a> ·
  <a href="#文档">文档</a>
</p>

<br />

<img src="./assets/di-animation.gif" alt="di animation" width="760" />

</div>

## 为什么选择 di

许多开源 AI 助手默认面向「单人本地使用」，一旦需要给团队多人共用，往往不得不在 **一人起一套实例/容器（内存与运维 × N）** 和 **共享同一目录（串隐私、泄密钥）** 之间做妥协。

di 选择了一条更适合 **个人与团队自托管** 的轻量化路线——以 **单控制面 + Linux 原生用户隔离 + 按需 Worker 回收**，用极低的硬件与运维门槛拿到核心安全隔离：

| 维度 | 单用户 Agent 多开 | 容器 / MicroVM 沙箱 | **di** |
|---|---|---|---|
| **多用户隔离** | 一人一套实例/Profile，运维成本 × N | 每用户独立容器/沙箱 | **原生多用户**：`/init` 自动分配独立 Linux UID 与 `0700` 家目录 |
| **密钥安全** | 通常随各实例分发 | 需额外网关或注入层 | **控制面零密钥代理**：全局 API Key 永不落盘用户目录 |
| **硬件与内存占用** | 常驻进程 × N（多开易吃满内存） | 较高（容器栈 + 镜像 + 沙箱开销） | **按需拉起、30 分钟空闲回收**：1C1G 可起步，**2C2G 即可稳定支撑 10~20 人小团队** |
| **前置依赖** | Node / Python 运行时 + 路由脚本 | Docker / gVisor / KVM | **零依赖单文件二进制**（免 Node / Python / Docker / 公网域名） |
| **宿主机融合** | 依赖手工配置 | 环境隔离，工具需镜像内重装 | 直接复用宿主机工具链；支持 `bind-os` 让 **SSH `di ask` 与飞书共享同一空间** |

> **坦诚的边界**：di 面向个人或内部团队自托管场景，用操作系统原生隔离替代重型容器；如果你需要向**公网完全不信任的陌生人**开放任意代码执行，请使用 gVisor / Firecracker MicroVM 等强沙箱方案（详见下方 [信任边界](#信任边界)）。

## 快速开始

### 一键安装与配置（Linux `x64`/`arm64` · macOS `arm64`）

目标机器无需安装 Node.js、pnpm 或 Bun：

```bash
curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh
```

脚本自动下载校验单文件二进制，并在首次安装时启动 `di setup` 五步向导（运行模式、全局大模型、飞书凭据校验、连通自检与后台开机自启服务）。再次运行同一命令会自动升级并平滑重启服务。

配置完成后，在飞书私聊机器人发送 `/init <账号名>`（例如 `/init alice`）即可开始对话。

### 日常运维

`di setup` 会记住本机默认数据目录，以下日常命令无需重复指定 `--data-dir`：

```bash
di service status          # 查看后台服务状态（Linux 也支持 systemctl status di）
di service logs -f         # 实时查看日志
di service reload          # 增删飞书机器人后 SIGHUP 增量热重载（不断线）
di doctor --probe          # 配置自检与飞书凭据实测
```

<details>
<summary>展开更多运维与管理命令</summary>

```bash
di channel feishu add      # 添加更多飞书机器人（支持角色提示词、专属模型与工具集）
di admin user list         # 查看用户、Linux 账号与飞书绑定
di info                    # 查看本机安装位置、写入文件与托管账号清单
di setup                   # 随时重跑向导调整配置
di uninstall               # 安全卸载（默认保留数据目录，可加 --dry-run / --purge-data）
```

</details>

### 本地 CLI 一次性调用

`di daemon` 运行时自动经本地控制面 Unix Socket 复用隔离 Worker 与全局模型代理（`os-user` 下普通 Linux 用户需先由管理员 `bind-os` / `add-os` 授权）；守护进程未运行时按 `service.json` 隔离模式执行：

```bash
di ask "总结当前目录结构"
printf '审查这段日志' | di ask --no-session
di ask --file ./report.pdf --json "提取关键指标"
di ask '!pwd'
```

## 核心特性

- **每用户独立空间**：独立 `.pi/agent/`（模型、认证、Settings、Session、Skill、Prompt Template、Extension）与 `workspace/`；私聊、群聊与话题按 `user + ConversationScope` 隔离队列与历史。
- **开箱即用的人格（Soul）与长期记忆**：可选内置 `personal-assistant` 模板预设（纯文件 + 轻量扩展，零额外数据库），支持 `/soul` 定制助手人格、`/remember` 沉淀跨会话记忆，并内置按需加载的 `/skill:di-guide` 使用指南。
- **Linux 系统用户隔离（`isolation.mode = "os-user"`）**：每个 di 用户映射独立 Linux 系统账号与 `0700` 家目录（`/home/di_<shortId>`），降权 `di _worker` 按真实 UID/GID 运行完整 pi/Shell/Extension，全局 API Key 仅由控制面本地代理流式注入，永不暴露给用户进程。
- **飞书多机器人闭环**：WebSocket 长连接（免公网域名）、Card 2.0 流式回复与超长分卡、群聊 `disabled / mention / open`、角色画像、重复 `App ID` 拦截、附件收发与外发确认。
- **可选内置浏览器能力**：默认关闭（零默认税），纯 TypeScript 轻量 CDP 引擎支持网页交互、工作区本地 HTML 预览与截图回传；支持宿主机无头 Chromium（`os-user` 下按用户独立 UID 启动、3 分钟空闲自动回收）与远程 CDP 双模式。
- **低成本升级底层 `pi`**：全仓所有 `@earendil-works/*` 依赖收口至单一防腐蚀适配层 [`packages/core/src/infrastructure/pi/sdk/pi-sdk.ts`](./packages/core/src/infrastructure/pi/sdk/pi-sdk.ts)，由架构测试与 SDK 契约测试守护。

## 架构概览

```text
               di（单文件入口 / CLI + Daemon + Worker）
           ┌───────────────────┴───────────────────┐
       di ask (CLI)                       di daemon (飞书多实例)
           │                                       │
           └──────────── PlatformAdapter ──────────┘
                               │
                               ▼
                         @di/core
          (CoreService · CommandService · AdminService)
                │ ports / domain 边界（零 pi 依赖）
                ▼
       infrastructure/pi（默认）  ←──  pi-sdk.ts 防腐蚀层
       ├── 单进程模式 (isolation.mode = "none")
       └── 降权多进程模式 (isolation.mode = "os-user")
```

## 信任边界

| 运行模式 | 适用场景 | 隔离能力 |
|---|---|---|
| `os-user`（Linux 推荐） | 多人共用单台 Linux 服务器 | Linux 内核级 `0700` 家目录与 UID/GID 隔离 + 全局 API Key 零暴露代理；仍共享宿主机内核、网络与 `/tmp` |
| `none`（默认轻量 / macOS） | 个人或受信小团队 | `read/edit/write` 限制在用户 Home 内；Shell 与 Extension 继承 daemon 宿主权限 |

详见 [功能与安全边界矩阵](./docs/feature-status.md#五安全边界与长期演进) 与 [Linux 系统用户隔离实现](./docs/implementations/os-user-isolation.md)。

## 源码开发与构建

需要 Node.js `24.13.x` 与 pnpm `10.28.2`：

```bash
pnpm install --frozen-lockfile
pnpm typecheck          # TypeScript 类型检查
pnpm test               # 全量单测、架构边界、集成与并发测试
pnpm build:binary       # 编译 dist/di 单文件可执行程序（内置 Bun，无需全局安装）
pnpm test:binary        # 编译并运行单文件烟雾测试
```

## 文档

完整协议驱动导航与「协议 ↔ 模块实现」矩阵见 [文档总导航](./docs/README.md)：

| 分层 | 文档 | 内容 |
|---|---|---|
| 入口 | [架构总览](./docs/architecture.md) · [功能与安全边界矩阵](./docs/feature-status.md) | 分层原则、身份与空间模型、已实现能力与安全边界 |
| 协议（What） | [协议总览](./docs/protocols/README.md) | `PlatformAdapter`、交互、认证输入、Conversation Scope、`AgentBackend`、Provider、管理运维与 IPC 稳定契约 |
| 实现（How） | [Core](./docs/implementations/core.md) · [pi 后端](./docs/implementations/pi-backend.md) · [Linux `os-user`](./docs/implementations/os-user-isolation.md) · [飞书](./docs/implementations/channel-feishu.md) · [CLI](./docs/implementations/channel-cli.md) | 各模块如何实现协议、SDK 防腐蚀层与测试守护 |
| 使用与运维 | [用户使用指南](./docs/user-guide.md) · [部署与管理员指南](./docs/deployment.md) · [CLI 使用指南](./docs/cli.md) · [配置样例](./docs/service-config.example.json) | 飞书日常上手、人格 Soul 与长期记忆定制、一键安装、多机器人与模板治理、成员权限管理与全量命令参考 |
| 草案 | [多渠道统一用户工作台](./docs/proposals/multi-channel-workspace.md) | Gateway API、Web 与 App 多端共用同一用户空间的演进设计 |
