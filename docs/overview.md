# Pi 多用户服务：平台总览

本文档汇总当前平台定位、已固化的架构决策和文档导航。早期方案三部曲统一收录在 `design/`；当前事实、核心机制、操作指南、稳定协议和实现映射分别由功能矩阵、`concepts/`、`guides/`、`protocols/` 与 `integrations/` 维护。适用于 pi 0.84+。

---

## 一、定位

**一个以 pi 为底层引擎的多用户 AI 编程助手服务平台**：

- 把单用户、终端里的 pi，变成可通过聊天渠道访问的多用户服务
- 每个用户拥有完全隔离的专属空间（家目录即世界）
- 管理员通过终端命令、对话命令（后续：独立控制台）管理全局配置
- 支持命令行使用，包括一次性任务模式
- 通过标准 `PlatformAdapter` 接口统一 CLI 与远程渠道；CLI 为默认可用的进程内渠道，当前远程渠道支持飞书（SDK 长连接），后续可扩展 Slack、Discord、桌面客户端等

---

## 二、总体架构

```
┌─────────┬─────────┬─────────┬─────────┐
│ 飞书渠道 │   CLI   │ 管理终端 │ 桌面客户端│   ← 入口层（薄壳）
│ WS长连接 │ 进程内渠道│ 本地进程 │  (规划)  │
└────┬────┴────┬────┴────┬────┴────┬────┘
     │    PlatformAdapter │ 直接调用 │ API 客户端
     ▼         ▼          ▼         ▼
┌─────────────────────────────────────┐
│  Daemon（Node/TS 后台服务进程）       │
│  ┌───────────────────────────────┐  │
│  │ CoreService     应用用例门面    │  │
│  │ CommandService  命令解析与执行  │  │
│  │ AgentBackend    Agent 稳定协议  │  │
│  │ ProviderMgmt    供应商稳定协议  │  │
│  │ UserSpace       家目录生命周期  │  │
│  │ IdentityService 身份映射       │  │
│  │ AdminService    管理操作唯一实现│  │
│  └───────────────────────────────┘  │
│  + WebSocket JSON-RPC API（预留）    │
└──────────────────┬──────────────────┘
                   ▼
┌─────────────────────────────────────┐
│  pi SDK（每用户一组实例级组件）        │
│  SessionManager · ResourceLoader    │
│  ModelRuntime · SettingsManager     │
└─────────────────────────────────────┘
```

### 关键架构原则

| 原则 | 说明 |
|------|------|
| **渠道自闭环** | 每个渠道 Adapter 自己完成事件接收、消息解析、流式更新、文件收发的完整闭环；渠道差异不泄漏到核心层 |
| **协议驱动** | 渠道调用 `CoreService`；application/domain 只依赖 `ports`，pi SDK 只存在于 `infrastructure/pi`，能力由 Port 与 capability 描述 |
| **命令分离** | 命令的解析、鉴权、执行在核心层（CommandService）；呈现与交互收集在渠道层（Adapter） |
| **pi 命令优先** | pi 已有且适用于服务渠道的同名命令，必须复用 pi 公共能力并保持核心语义；终端专属行为不伪造迁移；只有 pi 缺少的多用户服务能力才由 DI 补充 |
| **薄壳入口** | CLI / 管理终端 / 桌面端都是核心逻辑的薄封装，无独立业务逻辑；CLI 通过进程内 Adapter 复用渠道协议，但不依赖 daemon |

### 命令能力边界

| 类别 | 处理原则 | 示例 |
|------|----------|------|
| pi 已有且适用于聊天/API | 调用 pi `AgentSession`、`AgentSessionRuntime`、`ModelRuntime`、`SettingsManager` 等公共 API；保持默认值、持久化、作用域、认证和 session 行为一致 | `/model`、`/thinking`、`/tree`、`/provider auth/logout`、`/settings` |
| pi 已有但属于终端/TUI | 不为了命令齐全而模拟；仅在渠道存在真实等价语义时接入，并明确渠道差异 | `/hotkeys`、`/quit`、`/copy`、`/trust`；`!command`/`!!command` 已因存在 SDK 等价能力而接入 |
| pi 没有的服务能力 | 由 DI 提供，但继续使用 pi 的配置、凭据和会话格式，不建立平行体系 | `/provider`、`/admin`、远程 `/abort` |

命令名称相同不代表复制 pi TUI 代码；渠道层可把 Ctrl+S、多选面板和确认框转换为结构化 picker/confirmation，但不得改变底层语义，也不得把 `api` 等实现字段直接暴露给普通用户。Prompt Template、`/skill:name` 与 Extension slash command 由当前用户的 pi runtime 动态发现并交回 pi 分发；DI 内置命令优先，未知 slash command 不进入模型上下文。

### 各入口的实现方式

| 入口 | 方式 | 说明 |
|------|------|------|
| 飞书渠道 | Daemon 内的 FeishuAdapter（WS 长连接） | 无需公网回调地址，内网可部署 |
| CLI（一次性任务等） | **进程内 CliAdapter，直接 import core** | 默认可用，不经过 daemon，不作为 daemon 常驻 stdin 渠道 |
| 管理终端命令 | 直接调用 AdminService | 本地终端 |
| 管理对话命令 | `/admin` 前缀 + 管理员鉴权 | 走渠道消息流 |
| 独立控制台 | 挂 WebSocket API（后续） | Web 或 TUI，后补 |
| 桌面客户端 | API 客户端（后续） | Electron/Tauri/PWA 届时评估 |

---

## 三、核心设计决策

### 3.1 用户身份映射

内部 `user_id` 与渠道身份分离，通过绑定表关联：

```sql
-- 内部用户（家目录、会话、配置都跟着 user_id 走）
users:  user_id（内部短ID，如 u_a1b2c3）· display_name · status · created_at

-- 身份绑定（渠道应用实例内身份 → 内部用户）
identities:  platform · channel_instance_id · platform_user_id · account_name · user_id
             UNIQUE(platform, channel_instance_id, platform_user_id)
             UNIQUE(platform, channel_instance_id, account_name)
```

**消息到达流程**：

```
渠道事件 → 取应用实例和平台用户 ID → 查 identities
  ├─ 已初始化 → 得 user_id → 使用 /data/homes/{user_id}/
  └─ 首次使用 → 建立待初始化身份 → 用户发送 /init <账号名称>
                →应用内名称唯一校验 →创建完整家目录
```

**规则**：
- 文件路径只使用内部 `user_id`（如 `u_a1b2c3`），平台 ID 只存在于 identities 存储
- 飞书绑定键使用 `应用实例 + open_id`；同一成员在不同飞书应用中默认是不同内部用户
- `account_name` 是应用内用户可见名称，不直接作为磁盘路径；物理目录始终使用不可变 `user_id`
- 跨渠道或跨应用同一自然人：先各自独立成 user，后续只能由管理员显式合并身份——家目录等全部跟随目标 user_id，不自动合并文件
- MVP 阶段身份存储用 JSON 文件（`/data/users.json`），结构按上述模型设计，后续可换 SQLite
- 用户状态支持 `active` / `disabled`；禁用用户在创建家目录或 Agent runtime 前即被 Core 拒绝

### 3.2 家目录即世界

用户家目录是用户的全部世界范围，**所有操作都在家目录内进行**：

```
/data/homes/{user_id}/           ← 用户的世界边界
├── .pi/agent/                   ← pi 配置、会话、认证（详见架构文档）
└── workspace/                   ← 工作区：对话中文件操作的默认 cwd
```

- `cwd` 默认为 `workspace/`，不允许指定家目录之外的路径
- 全局配置（`/data/config/`）与管理员维护，用户不可见不可改
- 用户只能通过自己的身份访问自己的家目录

### 3.3 安全边界

Agent 文件工具以当前用户完整 Home 为边界，相对路径从 `workspace/` 解析，也可访问该用户 `.pi/agent/` 等目录；实现复用 pi 公共 read/edit/write 工具定义，仅替换文件 operations，并阻止归一化后或通过符号链接逃到 Home 外。当前这也意味着模型可读取该用户 auth.json 等内部秘密，风险由受信部署前提承担。

pi Agent 工具未配置时保持标准 `read/bash/edit/write`，用户可通过 `settings.json.defaultTools` 选择八种内置工具。Shell cwd 为当前用户 workspace，但不构成权限边界。`!command`/`!!command` 已通过公共 `AgentSession.executeBash()` 接入：前者进入后续模型上下文，后者记录但排除；二者同样继承共享 daemon 的宿主权限。

### 3.4 命令系统

命令分两层：

- **CommandService（核心层）**：解析（`/` 前缀）、鉴权（用户命令 / 管理员命令）、执行（调用 pi SDK）、返回**结构化结果**
- **Adapter（渠道层）**：将结构化结果渲染为渠道最佳形态，并收集用户交互

结构化结果类型与渠道降级：

| 结果类型 | 飞书 | CLI | 不支持卡片的渠道 |
|----------|------|-----|----------------|
| `text` | 文本消息 | stdout | 文本消息 |
| `picker`（选择） | 交互卡片 + 按钮 | 编号列表 + 数字输入 | 编号列表 + 回复序号 |
| `file` | 文件消息 | 写入本地路径 | 链接或省略 |
| `confirm` | 卡片确认按钮 | y/n 输入 | 文本确认 |

**pi 命令迁移映射**（设计背景见[渠道集成方案](./design/03-platform.md)，当前事实以[功能矩阵](./feature-status.md)为准）：

| 类别 | 命令 | 说明 |
|------|------|------|
| 直接迁移 | `/model` `/thinking` `/compact` `/new` `/resume` `/name` `/fork` `/clone` `/session` `/export` `/import` `/reload` | SDK 有对应 API；pi login/logout 由统一 `/provider` 入口编排 |
| 交互自定义 | `/model` `/thinking` `/resume` `/tree` 的选择器 | 核心返回 picker，渠道自定呈现 |
| 不迁移 | `/hotkeys` `/quit` `/copy` `/settings`(主题) `/llama` `/trust` | TUI 专属或尚无产品入口；`!command`/`!!command` 已接入 |
| 天然继承 | Prompt templates（`/模板名`）、Skills、Extension 命令 | 核心层行为，渠道无感知 |

### 3.5 管理体系

`AdminService` 是管理操作的**唯一实现**，三个入口都是薄壳：

```
终端命令（CLI）──┐
对话命令（/admin*，管理员鉴权）──┼──→ AdminService ──→ /data/config/* + users 存储
独立控制台（后续，走 API）──┘
```

- 管理员标记存储在 users 存储（`is_admin`）
- 管理命令不进入普通用户会话，避免误操作用户空间
- 当前命令：`model list`、`user list/merge/enable/disable`、`admin grant/revoke`、`runtime list/abort/invalidate`
- Runtime 运维通过稳定 `RuntimeAdministration` Port，不依赖 pi 类名；全局模型/凭据写操作仍待补充

### 3.6 配置策略

Daemon 长期非秘密配置使用 `{DATA_DIR}/config/service.json`，优先级为代码默认值 → 文件 → 环境变量 → 当前进程 flags。远程渠道必须显式 `enabled`；凭据仍来自环境或 Secret Store，凭据存在不代表启用。渠道由 registry 统一构造和管理生命周期。

「全局共享 + 用户覆盖」属于当前 pi infrastructure，由 `PiConfigService` 完成：

- models.json：服务层合并全局 + 用户 → `ModelRuntime.create({ modelsPath: 合并结果 })`
- API Key：链式 `CredentialStore`（用户优先 → 全局兜底）
- 设计背景见[配置管理方案](./design/02-config.md)；当前 pi 映射见[pi 集成文档](./integrations/pi.md)

---

## 四、模块划分（monorepo）

```
pi-service/
├── packages/
│   └── core/              # 共享 TypeScript 核心
│       ├── ports/         #   Agent、Provider、Platform、管理目录稳定协议
│       ├── application/   #   CoreService、CommandService、AdminService
│       ├── domain/        #   Identity、UserSpace、FileDelivery 业务规则
│       └── infrastructure/
│           ├── pi/        #   pi Agent、Provider、Config、Credential 与默认组合根
│           └── openai-compatible/ # 非 pi 参考验证 Backend（不作为产品入口）
├── apps/
│   ├── daemon/            # 后台服务进程：渠道装载 + API Server（预留）
│   │   └── channels/
│   │       └── feishu/    #   FeishuAdapter（WS 长连接、卡片、文件）
│   └── cli/               # 进程内 CliAdapter：一次性任务 + 管理命令
└── docs/                  # 本文档系列
```

- CLI 直接依赖 `core`，通过进程内 `CliAdapter` 使用同一渠道协议，不依赖 `daemon`
-唯一应用入口位于 `apps/di/`；CLI 与远程渠道在 `src/channels/` 下实现，`di daemon` 由渠道注册表按显式配置启停
- core 发布为内部包后，桌面客户端可直接复用或走 API

---

## 五、演进路线

```
阶段 0（已完成）：文本对话与基础交互
  飞书 WS 事件 → 身份映射 → 家目录初始化 → createAgentSession
  → session.prompt() → replyTo 原消息极简卡片（正文 + 单行灰色运行信息，暂不流式）
  + 同用户消息队列与事件去重
  + 基础命令（/help /new /session）
  + 模型查看/切换（/model，飞书下拉卡片 + 文本降级）
  + CLI 对话与基础管理命令

阶段 1（已完成）：体验增强
  飞书节流流式卡片与超长最终回复分卡
  文件收发（下载分析 / 用户确认后的自然语言发送）
  完整会话控制、模型、思考、设置和动态 pi 资源命令

阶段 2（主体已完成，安全项继续）：管理与配置
  统一 provider/模型/认证入口；secret/select/text/manual code 请求级续接
  CLI 一次性任务、附件输入与认证续接
  service.json、环境变量、进程 flags 与通用渠道注册表
  管理员角色、用户禁用、runtime 查询/abort/invalidate
  每用户队列上限；时间窗口限流、token/费用配额待完成
  read/edit/write 用户 Home 边界已完成；整体执行沙箱仍是严格多租户前置条件

阶段 3：渠道范围与扩展
  user + conversation scope 会话协议已完成，飞书群聊/话题可按配置启用
  独立控制台与 WebSocket/API Server
  更多渠道（Slack/Discord）和桌面客户端
  持久化 proposal、SQLite/多实例一致性
  Backend 核心替换验证与有界 Session 数据迁移已完成
```

---

## 六、技术决策记录

| # | 决策 | 理由 |
|---|------|------|
| 1 | Node.js + TypeScript monorepo | pi SDK 原生 TS；core 复用最大化 |
| 2 | pi SDK 集成（非 RPC 子进程） | 类型安全、组件实例化隔离、完全可控 |
| 3 | 飞书 SDK WS 长连接 | 无需公网回调，内网可部署，实时推送 |
| 4 | 内部 user_id + 身份绑定表 | 平台 ID 解耦、路径安全、跨渠道合并 |
| 5 | 文件系统隔离（方案一）起步 | 最简单可靠，目录结构为后续数据库方案预留语义 |
| 6 | CLI 进程内 Adapter 直接 import core | 复用渠道协议，同时保持一次性任务本地/脚本零依赖 |
| 7 | WebSocket JSON-RPC API 预留 | 桌面端/控制台的统一接入点 |
| 8 | 命令核心执行 + 渠道渲染分离 | 交互效果渠道自闭环，能力实现只有一份 |
| 9 | 管理三入口共享 AdminService | 行为一致，避免多实现漂移 |
| 10 | 完整能力与执行隔离分阶段 | 当前开放 pi 原生 Shell，并将 read/edit/write 扩展到用户完整 Home；风险在功能矩阵中显式记录，严格多租户依赖后续整体沙箱 |

---

## 七、文档索引

### 设计背景

| 文档 | 内容 |
|------|------|
| [design/](./design/README.md) | 早期方案、设计推导和历史实现想法；不作为当前代码或协议真源 |
| [design/01-architecture.md](./design/01-architecture.md) | 多用户隔离、存储和早期整体架构方案 |
| [design/02-config.md](./design/02-config.md) | 全局/用户配置、凭据组合和热重载方案 |
| [design/03-platform.md](./design/03-platform.md) | 渠道接入、飞书适配和命令交互方案 |
| [design/04-pi-one-shot-mode.md](./design/04-pi-one-shot-mode.md) | pi 一次性任务模式的早期调研；当前 CLI 行为以操作指南为准 |
| [design/05-complete-user-home-sandbox.md](./design/05-complete-user-home-sandbox.md) | 每用户完整 Home 执行沙箱的未来边界与当前过渡限制 |

### 当前参考文档

| 文档 | 内容 |
|------|------|
| [feature-status.md](./feature-status.md) | 功能能力矩阵：已支持、部分支持、待实现和开发优先级 |
| [concepts/conversation-scope.md](./concepts/conversation-scope.md) | Conversation Scope 的会话区分、隔离/共享边界和命令语义 |
| [guides/cli-one-shot.md](./guides/cli-one-shot.md) | DI CLI 一次性任务、内存 session 和原生 pi 对应关系 |
| [protocols/](./protocols/README.md) | 稳定协议索引：渠道适配、结构化交互和 Agent Backend |
| [integrations/pi.md](./integrations/pi.md) | pi 0.84.4 能力映射、耦合点、升级矩阵和替换评估 |
| [integrations/openai-compatible.md](./integrations/openai-compatible.md) | 非 pi 参考验证 Backend 的范围、Session 格式、符合性和迁移边界 |
