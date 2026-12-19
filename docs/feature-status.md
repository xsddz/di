# 功能与能力矩阵

本文只回答三件事：**当前已经实现什么、部分实现什么、尚未实现什么**。

详细架构见[平台总览](./overview.md)，协议与接口见[协议文档](./protocols/README.md)，pi 1.10.0 的实现映射见 [pi 集成映射](./integrations/pi.md)。

## 状态说明

| 状态 | 含义 |
|------|------|
| ✅ 已实现 | 已完成并接入当前实现 |
| 🟡 部分实现 | 已完成部分能力，但仍有明确缺失或限制 |
| ⏳ 待实现 | 已确定需要实现，但当前尚未完成 |
| 🚫 不实现 | 明确不提供，或不适用于 DI 的产品形态 |
| ◇ 待决策 | 是否实现尚未确定 |

## 当前产品范围

当前基线范围是：

- 基于 pi SDK 的多用户服务核心；
- CLI 一次性任务渠道；
- 飞书 WebSocket 多应用实例、单聊、群聊和话题渠道；
- 每用户独立会话、资源、模型、认证、设置和工作区；
- pi 中适合服务渠道的默认命令；
- Provider、管理员和文件收发等多用户服务补充能力。

交互式 CLI、其他渠道、公开互联网服务和多 daemon/集群部署不属于当前基线范围，但矩阵会记录其前置条件。一个 daemon 内连接多个飞书应用实例已属于当前基线。

---

## 一、核心架构与多租户隔离

### 1.1 核心架构

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 协议驱动分层 | ✅ | application/domain/ports 不依赖 pi；所有 `@earendil-works/*` 导入限定在 `infrastructure/pi/`，由架构测试约束 |
| Agent Backend | ✅ | `AgentBackend`、用户绑定 `UserAgentRuntime` 和 Conversation/Session/Model/Auth/Settings/Resource 子 Port 已落地 |
| Provider Management | ✅ | Provider 配置、发现、确认草稿和稳定 protocol 已从 pi 实现中抽象 |
| PlatformAdapter v1 | ✅ | CLI 与飞书使用同一入站、出站、能力和请求级控制面协议 |
| Runtime Administration | ✅ | 活动 runtime 查询、按用户 abort/invalidate 使用独立 Port |
| pi 默认组合根 | ✅ | `PiService` 组装 pi infrastructure；`CoreService` 可注入其他实现 |
| Agent Backend 完整符合性 | ✅ | PiAgentBackend 与非 pi 的 OpenAICompatible 参考实现共同通过基础和核心 conformance：handle、Scope、unsupported、dispose/shutdown、流式、abort、持久 Session 和模型选择 |
| 非 pi 参考 Backend | ✅ 验证 | 仅用于证明协议完整性和迁移边界；不接入产品配置、部署入口、用户命令或管理员选择，默认产品 Backend 仍只有 pi |
| Backend 数据迁移 | ✅ | `di.agent-migration` v1、SHA-256、preflight、批量失败回滚和 pi ↔ OpenAI-compatible 双向迁移已验证；仅迁移线性文本/名称/模型/时间，不迁移秘密与 pi 专属树/工具状态 |

### 1.2 身份与用户空间

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 渠道身份映射 | ✅ | `platform + channelInstanceId + platformUserId` 映射内部 user ID；同一成员跨应用默认隔离 |
| 飞书首次初始化 | ✅ | 首次使用发送 `/init <账号名称>`；名称在当前应用实例内唯一 |
| 内部用户 ID | ✅ | 文件路径只使用 `u_xxxxxx`，不使用应用名、账号名或渠道 open_id |
| 用户家目录 | ✅ | 初始化后每用户独立 `.pi/agent/`、`workspace/` 和 `workspace/inbox/` |
| 用户状态 | ✅ | 支持 active/disabled；禁用后 Core 在创建家目录或 runtime 前拒绝请求 |
| 手动身份合并 | ✅ | 管理员可转移身份绑定到目标 user ID |
| 自动跨渠道身份合并 | 🟡 | 已保留 union ID 数据位，但尚未据此自动合并 |
| 用户数据合并 | ⏳ | 身份 merge 不合并两个用户家目录、session 或配置内容 |

### 1.3 pi 数据与资源隔离

| 隔离对象 | 状态 | 当前实现 |
|----------|------|----------|
| Session | ✅ | 每用户独立 pi sessions 目录和活动 runtime |
| Skills | ✅ | 从当前用户 agentDir 加载 |
| Extensions | ✅ | 从当前用户 agentDir 加载 |
| Prompt Templates | ✅ | 从当前用户 agentDir 加载 |
| AGENTS.md/上下文文件 | ✅ | 使用当前用户 agentDir 与 workspace |
| settings.json | ✅ | 每用户独立 SettingsManager |
| models.json/models-store | ✅ | 全局模型基础上叠加用户配置，运行缓存按用户隔离 |
| auth.json/OAuth | ✅ | 用户凭据优先、全局凭据兜底；用户操作不能删除全局凭据 |
| 工作区与附件 | ✅ | 入站附件、导入导出和文件发送均限制到当前用户空间并二次校验 |
| read/edit/write 工具 | ✅ 受信前提 | 复用 pi 公共定义和原有 schema/截断/diff；相对路径从 workspace 解析，可访问当前用户完整 Home，归一化后或通过符号链接逃到 Home 外会被阻止 |
| Agent 访问 `.pi/agent` | ✅ 开放 | 当前用户完整 Home 均属 Agent 文件能力范围，包括 models/settings/session 与 auth.json；模型可读取凭据明文的风险由受信部署前提承担 |
| Agent 工具配置 | ✅ 受信前提 | 未配置时保持 pi 标准 `read/bash/edit/write`；用户 `settings.json.defaultTools` 可选择 read/bash/powershell/edit/write/grep/find/ls，同名 Home 文件工具覆盖也遵循该设置 |

> 数据、Session 和 runtime 已按用户组织；文件工具边界是用户 Home。Shell、文件工具和 Extension 尚无 OS 级用户执行边界，严格多租户风险见第五章。

### 1.4 会话与并发

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 活动会话缓存 | ✅ | 每个 `user + ConversationScope` 复用独立 runtime，空闲 30 分钟释放 |
| 会话范围串行 | ✅ | 普通操作按 `user + scope` 独立排队；不同用户和不同 Scope 可并行 |
| 队列上限 | ✅ | 默认每用户最多 8 个执行中/等待操作，可配置 1–100；超限返回 `operation.busy` |
| 立即中止 | ✅ | `/abort` 绕过队列和上限，中止生成/压缩并取消旧等待请求 |
| Conversation Scope | ✅ | runtime、session 目录、队列和 abort 按 `user + direct/group/thread scope` 隔离；scope 目录使用哈希，不泄漏渠道 chat ID；机制见 [Conversation Scope](./concepts/conversation-scope.md) |

---

## 二、用户命令

### 2.1 已接入的 pi 会话与模型命令

| 命令 | 状态 | 当前语义 |
|------|------|----------|
| `/help` | ✅ | 静态命令始终可见；runtime 可创建时追加 Prompt/Skill/Extension 命令 |
| `/new` | ✅ | 使用 pi runtime 创建并切换新会话 |
| `/abort` | ✅ | DI 补充的远程立即中止入口 |
| `/compact [指令]` | ✅ | 使用 pi 手动压缩，支持自定义指令 |
| `/resume [序号\|sessionId]` | ✅ | 仅列出并恢复当前用户历史会话 |
| `/session` | ✅ | 展示 pi 会话、消息、工具、token、费用和缓存统计 |
| `/name [名称]` | ✅ | 查看或设置当前会话名称 |
| `/fork [序号\|entryId]` | ✅ | 从历史用户消息处分叉新会话 |
| `/clone` | ✅ | 克隆当前活动分支 |
| `/tree [...]` | ✅ | 浏览并导航会话树，支持摘要和自定义摘要指令 |
| `/export [路径]` | ✅ | 导出 HTML/JSONL 到当前用户工作区，不自动外发 |
| `/import <路径.jsonl> --confirm` | ✅ | 仅导入当前用户工作区文件，替换前要求确认 |
| `/reload` | ✅ | 重载当前用户 Extensions、Skills、Prompts 和上下文资源 |
| `/model [...] [--default]` | ✅ | 默认只切换当前 session；`--default` 使用 pi 持久化语义 |
| `/thinking [...] [--default]` | ✅ | 只显示当前模型支持的等级；默认 session-only |
| `/scoped-models` | ✅ | 管理当前 runtime 与持久化 `enabledModels` |
| `/settings` | ✅ | 只开放服务真实消费的 autoCompact、autoRetry、blockImages、enableSkillCommands |

### 2.2 Provider、认证与资源命令

| 命令/能力 | 状态 | 当前边界 |
|-----------|------|----------|
| `/provider` | ✅ | 统一展示供应商、模型配置和认证状态 |
| `/provider auth` | ✅ | 复用 pi ModelRuntime 登录；支持 OAuth、device code、API Key、select、text、manual code |
| `/provider logout` | ✅ | 只删除当前用户存储凭据 |
| `/provider add` | ✅ | 支持协议选择、模型发现/回退、安全确认和原子写入 |
| `/provider edit` | 🟡 | 支持 Base URL、协议和模型 ID；尚未开放安全版 headers、compat、modelOverrides |
| `/provider remove` | ✅ | 显式确认后删除用户配置 |
| `/provider reset` | ✅ | 重置 pi 内置供应商的用户级覆盖，不删除认证 |
| Prompt Template 命令 | ✅ | 动态发现并交由 pi 展开执行；DI 内置命令优先 |
| `/skill:name` | ✅ | 动态发现并由 pi 执行，受 enableSkillCommands 控制 |
| Extension slash command | ✅ | 管理员预装或当前用户目录中的受信任 Extension 可动态执行 |
| 用户 package 管理 | ◇ | 当前可加载已存在资源，但未提供 install/remove/update/list；是否允许普通用户管理 npm/git package 待产品决策 |

### 2.3 pi 默认命令取舍

| pi 命令/能力 | 状态 | 处理原则 |
|--------------|------|----------|
| `/login`、`/logout` | ✅ 已替代 | 用户入口统一为 `/provider auth/logout`，底层仍使用 pi ModelRuntime |
| `/share` | ◇ | 会把会话发送到 GitHub Gist；如接入必须有外发确认，当前未实现 |
| `/llama` | ◇ | 特殊 llama.cpp router 下载/加载管理，是否纳入服务范围待决策 |
| `/changelog` | ◇ | 仅展示 pi 版本历史，价值较低，当前未实现 |
| `/copy` | 🚫 | 系统剪贴板/TUI 能力，不迁移到远程渠道 |
| `/hotkeys` | 🚫 | TUI 快捷键帮助，不适用于服务渠道 |
| `/quit` | 🚫 | TUI 进程控制，不允许远程用户关闭服务 |
| `/trust` | 🚫 | pi 项目 TUI trust 流程，不伪造为聊天命令 |
| `!command`、`!!command` | ✅ | Core 在模型与 slash-command 路由前执行；`!` 结果进入当前 Scope 后续模型上下文，`!!` 记录到 Session 但从模型上下文排除；支持流式进度和 `/abort` |

未知 slash command 会在进入 Agent/model context 前被拒绝。

---

## 三、应用入口与渠道能力

### 3.1 单入口与 CLI

| 能力 | 状态 | 当前边界 |
|------|------|----------|
|唯一 `di` 入口 | ✅ | `init`、`doctor`、`channel`、`ask`、`daemon`、`admin`、`user` 为同一 `apps/di` 应用的子命令，统一支持 `--data-dir` |
| 独立部署初始化与自检 | ✅ | `di init` 生成数据目录、`service.json` 与 `daemon.env.example`；`di doctor` 支持自动加载 `{DATA_DIR}/config/daemon.env`、`--env-file` 及 `--probe` 飞书凭据实测 |
| Bun 单文件构建 | ✅ 验证 | `pnpm build:binary` 生成 `dist/di`；已验证初始化、多机器人配置、全局模型/凭据配置、自检、CLI、直接 Shell 和用户 Home 外部 TypeScript Extension 动态加载；跨平台产物需在对应 Runner 构建 |

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 进程内 CliAdapter | ✅ | 直接 import Core，不依赖 daemon，不常驻监听 stdin |
| Unix 单次任务 | ✅ | 每次执行一条独立对话或 slash command，输出最终结果后退出 |
| 默认独立 Session | ✅ | 需要 Agent runtime 时使用 pi `SessionManager.create()` 新建任务，不自动继续最近 CLI Session；任务产生记录时保存 JSONL 供查询或显式 `/resume` |
| stdin | ✅ | 参数和管道内容可组合，限制 10 MiB |
| `--json` | ✅ | stdout 输出单行 OutgoingMessage JSON |
| `--no-session` | ✅ | 使用 pi `SessionManager.inMemory()`，本次独立任务不创建 session JSONL |
| `--model`/`--thinking` | ✅ | 仅影响本次独立任务，不修改用户默认值 |
| `--file` | ✅ | 可重复提供本地附件，由 Core 再次校验并写入用户 inbox |
| TTY 认证续接 | ✅ | API Key 无回显；select/text/manual code 在同一进程续接；非 TTY 拒绝交互输入 |
| 出站附件写出 | ⏳ | OutgoingAttachment 尚不自动保存到调用者指定路径 |
| 交互式连续 CLI | ◇ | 当前明确定位为一次性独立任务；REPL/终端流式 UI 留待独立模式 |

### 3.2 飞书

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 多应用 WebSocket | ✅ | 一个 daemon 可按命名实例创建多条官方 LarkChannel 长连接；支持 `di channel feishu list/add/update/auth/enable/disable/remove/test`、交互式向导与 `SIGHUP` 增量热重载 |
| 机器人级角色设定 | ✅ | 各飞书实例支持独立 `description`、`defaultModel`、`systemPrompt`（受管 `APPEND_SYSTEM.md`）、`defaultTools` 与 `templateDir` 初始化资源模板 |
| 显式启停 | ✅ | 每个实例只在 `service.json` 中声明 `enabled` 和策略；凭据环境变量存在不代表启用 |
| 单聊文本与富文本 | ✅ | 使用 replyTo 回复原消息；支持 `text` 及 `post` 富文本/图文混发（平台资源占位符在 Adapter 层剥离） |
| Card 2.0 | ✅ | 简洁正文、picker、confirmation 和单行运行信息 |
| 流式回复 | ✅ | 完整正文快照，1 秒节流，最终结果覆盖中间状态 |
| 长回复分卡 | ✅ | 最终按段落分卡且不丢正文；状态和确认控件只在末卡 |
| 认证输入 | ✅ | 单聊 password/select/text/manual code，不进入普通消息或 session |
| 图片输入 | ✅ | PNG/JPEG/WebP，保存 inbox 并作为 pi 图片输入 |
| 普通文件输入 | ✅ | 保存到当前用户 inbox，Agent 可按路径读取 |
| 文件/图片发送 | ✅ | 仅在 Agent 提案并由用户确认后发送 |
| 附件限制 | ✅ | 最多 5 个、单个 20 MiB、总计 30 MiB；Adapter/Core 双重校验 |
| 群聊与线程 | ✅ | groupMode 支持 disabled/mention/open；direct、group、thread 使用独立 session scope，卡片回调保持原 scope，群回复可进入话题 |
| 音频、视频、贴纸 | ◇ | 不在当前基线范围，Adapter 会明确提示不支持 |
| 大文件流式传输 | ◇ | v1 使用有界 base64；是否增加分片协议待后续渠道需求决定 |

### 3.3 渠道扩展

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 通用渠道注册表 | ✅ | `di daemon` 按严格 service.json 配置构造和管理 Adapter 生命周期 |
| Slack/Discord | ◇ | PlatformAdapter 已预留，尚无具体 Adapter |
| Web/API | ◇ | 尚无 API Server；未来控制台和桌面端可复用 Core |

---

## 四、管理员能力

| 命令/能力 | 状态 | 当前边界 |
|-----------|------|----------|
| `/admin ...` 命令族 | ✅ | 鉴权与统一 AdminService 已完成；对话与 CLI 共享非秘密命令，全局凭据写入限定在受信任本地 CLI |
| `model list/default` | ✅ | 查看全局模型状态与默认模型，支持设置或清除全局默认模型 |
| `provider list/add/override/remove/add-model/remove-model` | ✅ | 支持全局自定义供应商、内置供应商 Base URL 覆盖、模型增删与原子 `ModelRuntime` 校验回滚；全局配置更新后运行中 daemon 自动热刷新 |
| `auth list/set/remove` | ✅ | 本地 CLI 通过无回显 TTY、`--stdin` 或 `--from-env` 安全写入 `0600` 全局 `auth.json`，不通过命令行明文或聊天消息收集密钥 |
| `user list` | ✅ | 查看内部用户、管理员和禁用状态 |
| `user merge <from> <to>` | 🟡 | 只转移身份绑定，不合并家目录数据 |
| `user enable/disable` | ✅ | 禁用时 abort 并 invalidate runtime |
| `admin grant/revoke` | ✅ | 设置或撤销管理员 |
| `runtime list` | ✅ | 查看活动操作、排队数和缓存状态，不暴露 prompt/凭据 |
| `runtime abort/invalidate` | ✅ | 按内部 user ID 管理 runtime |
| 删除/归档用户 | ⏳ | 尚未实现，也不会自动删除家目录 |

---

## 五、安全边界与专项

安全能力不能用提示词、命令黑名单或普通 cwd 设置代替。当前优先提供完整 pi 能力，并在本章明确共享宿主执行与用户内部秘密暴露风险；严格多用户部署仍需整体执行沙箱。

### 5.1 已实施的文件、秘密与副作用边界

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 入站附件校验 | ✅ | 数量、单个大小、总大小、base64、MIME 和图片魔数双重校验 |
| 用户 Home 文件边界 | ✅ 受信前提 | Agent read/edit/write 可访问当前用户完整 Home，阻止归一化后和符号链接逃到 Home 外；包括 auth.json 在内的用户内部秘密可被模型读取 |
| 文件发送确认 | ✅ | proposal 绑定用户、短时有效、单次使用，并重新校验路径、大小和摘要 |
| 自动文件外发 | 🚫 | Agent 生成文件后不会自动发送，必须由用户明确请求并确认 |
| Provider 保存确认 | ✅ | 用户绑定草稿、超时、取消、pi 权威校验和原子回滚 |
| Provider 发现网络边界 | ✅ | 仅公网 HTTPS，拒绝私网、本地、保留地址和重定向 |
| 认证输入控制面 | ✅ 受信前提 |认证流程不会主动把 API Key 写入普通消息、slash command 或 interaction value；但文件工具可读取用户 auth.json，模型可能将其带入上下文或 Session |
| 会话范围隔离 | ✅ | direct/group/thread 不复用私聊 session；卡片无法恢复原 Scope 时安全过期 |

### 5.2 明确禁用或受信任前提

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| Agent Shell | ⚠️ 受信 | pi 原生 Shell 已开放并以当前用户 workspace 为 cwd；cwd 不是权限边界，命令可继承 daemon 可见的宿主文件、进程、环境和网络，因此当前只适用于受信用户与受信任务 |
| `!command` / `!!command` | ⚠️ 受信 | 已复用 `AgentSession.executeBash()` 的 pi 语义；命令不经过模型决策，但仍继承共享 daemon 的宿主权限 |
| Extension 执行 | ⚠️ 受信 |资源目录按用户隔离，但 Extension 代码仍运行于共享 daemon；用户可修改的 Extension 必须视为具有宿主进程权限 |
| 用户 Package 管理 | ◇ |尚无 DI 管理命令；用户可通过已开放的 Shell 使用宿主已有包管理器，执行风险与 Shell/Extension 相同 |
| Provider 高级字段 | 🟡 | 不整体透传 headers、apiKey、samplingParams、compat、modelOverrides；如接入必须逐字段 allowlist |

### 5.3 待实施的独立安全专项

| 专项 | 状态 | 当前边界 |
|------|------|----------|
| 整体执行沙箱 | ⏳ | 目标是让 Shell、脚本、Package、Extension 与联网执行统一进入每用户完整 Home 的独立执行边界；具体技术留待专项设计，见[设计设想](./design/05-complete-user-home-sandbox.md) |
| Extension/Package 安全 | ⏳ | 尚无不可信代码的来源审核、安装权限和独立执行边界 |
| 公开服务防护 | ⏳ | 时间窗口限流、token/费用与磁盘配额、滥用检测尚未实现；公开互联网部署前必需 |
| 数据生命周期 | ⏳ | 尚无 session/inbox/proposal 自动清理、归档、删除、备份和恢复策略 |
| 可观测与审计 | ⏳ | 尚无完整结构化日志、Trace、指标、健康检查和安全审计日志 |
| 多 daemon/集群一致性 | ⏳ | 当前只支持单 daemon 内多个渠道应用实例；多个 daemon 共享数据所需的数据库、分布式锁、队列和控制状态协调尚未实现 |
| 网络与秘密管理 | ⏳ | Secret Store、轮换、最小权限和统一出站策略属于受信部署外的后续能力 |

当前单 daemon、受信部署的 CLI + 飞书形态不要求一次性完成全部专项；对应部署形态出现时转为前置条件。

---

## 六、验证与后续扩展

### 当前验证

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 自动化测试 | 🟡 | 已覆盖架构、Provider、认证输入、CLI/飞书；pi 与非 pi 参考实现共同通过核心 conformance，并验证双向迁移；外部 OAuth/真实商业模型仍需按环境验证 |
| 稳定 Backend 错误 | 🟡 | 已处理 pi `stopReason=error` 的 resolve 路径，并将 401/403、模型 404、一般请求 4xx、429/5xx、网络断连、session、busy、aborted 机械归类；用户输出保留底层接口错误文本而不推测原因，默认不暴露本地堆栈，未知新异常仍归入 backend.unknown |
| 干净构建 | ✅ | `pnpm clean` 后可重新 typecheck/build/test，无旧目录产物 |

### 非当前基线，但公开或规模化部署时需要

以下不是当前 CLI + 飞书的核心功能缺口；涉及的安全前置条件以第五章为准：

- 时间窗口请求限流、token/费用配额；
- 磁盘配额、session/inbox 自动清理；
- 结构化日志、Trace、指标和健康检查；
- SQLite/数据库、多进程和多 daemon/集群一致性；
- 持久化 Provider/file proposal；
- 独立管理控制台、桌面客户端和其他渠道；
- CI/CD。

这些能力应在进入公开服务、规模化运行或多 daemon/集群部署阶段时再纳入对应里程碑。
