# 功能与能力矩阵

本文只回答三件事：**当前已经实现什么、部分实现什么、尚未实现什么**。详细架构、协议和实现语义分别见[平台总览](./overview.md)、[协议索引](./protocols/README.md)和 [pi 集成映射](./integrations/pi.md)。

## 状态说明

| 状态 | 含义 |
|------|------|
| ✅ 已支持 | 已接入当前主流程，并通过类型检查、构建或针对性冒烟验证 |
| 🟡 部分支持 | 主体能力可用，但仍有明确边界或缺失分支 |
| ⏳ 待实现 | 当前代码尚未提供 |

---

## 一、核心能力

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 多用户身份映射 | ✅ | `platform + platformUserId` 映射内部 user ID，首次访问自动开通 |
| 用户家目录 | ✅ | 每用户独立 `.pi/agent/` 和 `workspace/` |
| 用户会话持久化 | ✅ | 使用用户独立的 pi sessions 目录 |
| 活动会话缓存 | ✅ | 每用户一个活动 runtime，空闲 30 分钟释放 |
| 用户请求并发 | ✅ | 同一用户普通操作串行，不同用户并行；默认每用户最多 8 个执行中/等待操作，超限返回 operation.busy；`/abort` 绕过队列与上限 |
| 全局与用户配置合并 | ✅ | 用户 provider 配置覆盖全局同名配置 |
| 用户与全局凭据组合 | ✅ | 用户凭据优先、全局凭据兜底；用户操作不能删除全局凭据 |
| 模型与思考切换 | ✅ | 当前会话与显式保存默认值分离，复用 pi 语义 |
| 模型作用域 | ✅ | runtime 立即生效，显式保存到 pi `enabledModels` |
| Prompt Template、Skill、Extension 命令 | ✅ | 当前用户 runtime 动态发现并由 pi 执行；DI 内置命令优先 |
| 未知 slash command 拦截 | ✅ | 未注册命令不会进入 Agent 或模型上下文 |
| 协议驱动核心 | ✅ | application/domain/ports 不依赖 pi；Agent、用户 runtime、Provider、Platform、管理目录 Port 与 pi composition root 已落地，并由架构测试约束依赖方向 |
| Agent Backend 符合性 | 🟡 | capability、同用户 handle、跨用户隔离、dispose/shutdown 失效、注入和稳定错误测试已落地；真实流式、认证与 session 全生命周期全集仍需补充 |
| 跨渠道自动合并身份 | 🟡 | 支持管理员手动 merge，尚未自动使用 union ID 合并 |

---

## 二、用户命令

| 命令/能力 | 状态 | 当前边界 |
|-----------|------|----------|
| `/help` | ✅ | 显示静态命令和当前可加载的动态 pi 命令；没有可用模型时仍能显示静态帮助 |
| `/new` | ✅ | 创建并切换到新的持久化会话 |
| `/abort` | ✅ | 中止生成或压缩，并取消尚未开始的旧排队请求 |
| `/compact [指令]` | ✅ | 使用 pi 压缩当前上下文，支持自定义压缩指令 |
| `/resume [序号\|sessionId]` | ✅ | 列出并恢复当前用户历史会话 |
| `/session` | ✅ | 显示会话、消息、工具、token、费用和缓存统计 |
| `/name [名称]` | ✅ | 查看或设置当前会话名称 |
| `/fork [序号\|entryId]` | ✅ | 从历史用户消息之前创建独立会话 |
| `/clone` | ✅ | 从当前活动分支克隆独立会话 |
| `/tree [...]` | ✅ | 浏览和导航会话树，支持不摘要、摘要和自定义摘要指令 |
| `/export [相对路径]` | ✅ | 导出 HTML 或 JSONL 到用户工作区，不自动外发 |
| `/import <相对路径.jsonl> --confirm` | ✅ | 仅导入用户工作区文件，替换会话前要求显式确认 |
| `/reload` | ✅ | 重载当前用户的 pi 资源和上下文文件 |
| `/model [...] [--default]` | ✅ | 查看或切换模型；默认只影响当前会话，显式保存默认值 |
| `/thinking [...] [--default]` | ✅ | 仅显示当前模型支持的等级；默认只影响当前会话 |
| `/settings` | ✅ | 仅开放当前服务真实消费的安全设置白名单 |
| `/scoped-models` | ✅ | 管理当前和持久化模型作用域 |
| `/provider` | ✅ | 统一查看 pi 注册供应商、用户配置和认证状态 |
| `/provider auth <provider>` | ✅ | OAuth、device code、API Key、选择、普通文本和 manual code 均通过请求级认证控制面续接，不进入普通消息或 session |
| `/provider logout <provider>` | ✅ | 删除当前用户存储凭据，不影响全局、环境变量或 `models.json` 认证 |
| `/provider add` | ✅ | 新增兼容供应商，保存后在支持渠道继续认证 |
| `/provider edit` | 🟡 | 支持自定义供应商和内置供应商 Base URL 覆盖；尚未完整开放 pi `headers`、`compat`、`modelOverrides` 等配置 |
| `/provider remove` | ✅ | 显式确认后删除自定义供应商或用户配置 |
| `/provider reset` | ✅ | 仅重置 pi 内置供应商的用户级 Base URL 覆盖，恢复内置目录且不删除用户认证 |
| Prompt Template 命令 | ✅ | 与 DI 内置命令不冲突时由 pi 展开和执行 |
| `/skill:name` | ✅ | 受 pi `enableSkillCommands` 设置控制 |
| Extension slash command | 🟡 | 可由 pi 执行；尚未增加多用户权限分级、allowlist 和副作用审计 |
| `/admin ...` | ✅ | 共享 AdminService，支持模型/用户/管理员/runtime 管理；全局配置写操作仍单列为待实现 |

以下 pi 终端/TUI 专属命令不直接迁移到聊天渠道：`/hotkeys`、`/quit`、`/copy`、`/trust`、`!command`、`!!command`。

---

## 三、渠道能力

渠道行为遵循 [PlatformAdapter v1](./protocols/channel-adapter.md)，结构化动作见[交互协议](./protocols/interaction.md)，秘密认证输入见 [Secret Input 协议](./protocols/secret-input.md)。

### CLI

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 进程内 `CliAdapter` | ✅ | 直接 import core，不依赖 daemon，不常驻监听 stdin |
| `di ask <message>` | ✅ | 通过标准 `IncomingMessage` / `OutgoingMessage` 执行对话和命令 |
| `di user` | ✅ | 查看本地用户、家目录和工作区 |
| `di admin ...` | ✅ | 可信终端入口，直接调用同一 `AdminService` |
| Unix 风格单次执行 | ✅ | 每次进程执行一条对话或 slash command，输出最终结果后退出；交互式连续对话留待独立模式 |
| stdin 管道输入 | ✅ | 参数可与管道内容合并；纯管道也可作为消息，限制 10 MiB |
| `--json` 输出 | ✅ | 输出单行序列化 `OutgoingMessage`，便于脚本解析 |
| `--model` / `--thinking` 参数 | ✅ | 仅影响本次进程的活动 session，不修改默认值 |
| `--no-session` | ✅ | 使用 pi `SessionManager.inMemory()`，不读取或创建 session JSONL |
| TTY 认证输入 | ✅ | API Key 无回显；select/text/manual code 在同一次 `di ask` 进程内续接；非 TTY 明确拒绝交互输入 |
| picker/confirmation 延续 | 不适用 | 当前 CLI 定位为单次命令；需要多步选择或 proposal 确认时使用显式 slash command 或飞书 |
| 流式终端输出 | 不适用 | 当前单次命令只输出最终结果；流式 UI 属于后续交互式 CLI |
| 图片和文件参数 | ✅ | 显式 `--file <path>` 可重复指定，转换为标准有界附件并由 Core 再次校验、落入当前用户 inbox |
| 出站附件处理 | ⏳ | 当前不自动写出 `OutgoingAttachment` |

### 飞书

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| WebSocket 长连接 | ✅ | 使用官方 `LarkChannel`，支持重连和渠道级事件去重 |
| 显式启停 | ✅ | `service.json`、环境变量和 daemon flags 均可覆盖；凭据存在不会隐式启用 |
| 单聊文本 | ✅ | 处理 `p2p` 消息 |
| 回复原消息 | ✅ | 使用 `replyTo` |
| Card 2.0 | ✅ | 支持简洁正文、运行信息、picker 和 confirmation |
| 流式回复 | ✅ | 完整正文快照更新，1 秒节流，最终结果覆盖中间状态 |
| 认证输入控制面 | ✅ | 单聊 Card 2.0 支持 password、select、text 和 manual code，直接续接 pi 认证，不进入普通消息或 Agent session |
| 图片输入 | ✅ | 支持 PNG、JPEG、WebP，保存到用户 inbox 并作为 pi 图片输入 |
| 普通文件输入 | ✅ | 保存到用户 inbox，模型可从工作区读取 |
| 文件和图片发送 | ✅ | 仅在 Agent 提案并经用户确认后发送 |
| 附件限制 | ✅ | 最多 5 个、单个 20 MiB、总计 30 MiB；Adapter 与 core 双重校验 |
| 群聊、@机器人和话题线程 | 🟡 | Adapter 策略与线程回复已实现；registry 当前只允许 disabled，等待 `user + conversation scope` 会话隔离后开放，避免单聊上下文进入群聊 |
| 音频、视频和贴纸 | ⏳ | 当前明确提示不支持 |
| 长回复分页或分卡 | ✅ | 流式中间态有界；最终按段落分成多张 Card 2.0，正文不丢失，状态与确认控件仅在末卡 |
| 大文件流式传输 | ⏳ | 当前使用有界 base64 协议 |

### 其他渠道

| 渠道 | 状态 | 当前边界 |
|------|------|----------|
| Slack | ⏳ | 尚无 Adapter |
| Discord | ⏳ | 尚无 Adapter |
| Web/API | ⏳ | JSON-RPC/API Server 尚未实现 |
| 桌面客户端 | ⏳ | 尚未实现 |
| 通用渠道配置文件 | ✅ | `{DATA_DIR}/config/service.json` 严格 schema；默认值 → 文件 → 环境 → flags；daemon 通过渠道注册表统一构造 Adapter |

---

## 四、管理员能力

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| `admin model list` | ✅ | 查看全局模型配置 |
| `admin user list` | ✅ | 查看内部用户列表 |
| `admin user merge <from> <to>` | 🟡 | 转移身份绑定，不合并两个用户家目录的数据 |
| 渠道 `/admin ...` | ✅ | 先检查 `isAdmin`，再调用同一 `AdminService` |
| 设置或取消管理员 | ✅ | `admin grant|revoke <userId>` |
| 禁用或启用用户 | ✅ | `user disable|enable <userId>`；禁用时终止并失效 runtime，Core 在执行前门禁 |
| 删除用户 | ⏳ | 尚未实现；不会隐式删除用户家目录 |
| 查看 runtime 和请求队列 | ✅ | `runtime list` 返回活动操作、排队与缓存状态，不暴露 prompt/凭据 |
| 中止或失效指定用户 runtime | ✅ | `runtime abort|invalidate <userId>` 走稳定 RuntimeAdministration Port |
| 管理全局配置和凭据 | ⏳ | 当前通过文件或部署环境维护 |
| 管理控制台 | ⏳ | 尚未实现 |

---

## 五、安全与生产能力

| 能力 | 状态 | 当前边界 |
|------|------|----------|
| 用户路径计算与基础校验 | ✅ | 家目录、工作区、附件、导入导出和文件发送已有边界检查 |
| 文件发送确认 | ✅ | proposal 用户绑定、短时有效、单次使用，并重新校验路径、大小和摘要 |
| Provider 配置原子写与回滚 | ✅ | pi 校验失败时恢复原配置 |
| Provider 自动发现网络边界 | ✅ | 仅公网 HTTPS、拒绝私网/本地地址和重定向 |
| Secret Input 隔离 | ✅ | API Key 不进入普通消息、命令字符串、Agent prompt 或 session |
| read/edit/write 工具强制隔离 | ⏳ | pi 默认工具尚未替换或策略包装 |
| bash 沙箱 | ⏳ | 尚无容器、降权、命令策略和网络限制 |
| Extension 权限和审计 | ⏳ | 尚未按用户限制扩展命令和副作用 |
| 请求限流、队列上限和配额 | 🟡 | 已有可配置每用户队列上限（1–100）和 operation.busy；尚无时间窗口限流、token/费用配额 |
| 结构化日志、Trace 和审计 | ⏳ | 当前主要使用 console 日志 |
| 稳定 Backend 错误 | 🟡 | pi 用户队列边界已统一包装 BackendError，模型/认证/session/忙碌/取消有稳定 code；仍需逐用例细化少量 backend.unknown |
| 健康检查和指标 | ⏳ | 尚未实现 |
| 多进程/多实例一致性 | ⏳ | JSON 身份存储和内存 proposal 不支持分布式事务 |
| 自动化测试体系 | 🟡 | 已覆盖 Backend 基础符合性、架构边界、认证控制面、CLI、Card schema、服务配置、渠道策略和管理员用例；仍缺真实模型端到端全集 |
| CI/CD | ⏳ | 尚未配置 |

> 当前适合内部可信用户验证。read/edit/write/bash 和 Extension 安全边界完成前，不应开放给互不信任的多租户用户。
