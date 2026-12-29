# 功能与安全边界矩阵

本文记录 DI 当前版本（`pi 1.10.0`）的权威能力状态、安全边界与长期演进范围。

| 状态 | 含义 |
|---|---|
| ✅ | 已实现并纳入自动化测试 |
| 🟡 | 部分实现，存在明确边界限制 |
| ⏳ | 尚未实现，留待后续里程碑 |
| 🚫 | 明确不提供 |

---

## 一、核心架构与多用户隔离

| 能力 | 状态 | 说明 |
|---|---|---|
| 协议驱动分层 | ✅ | `ports / domain / application` 零 `infrastructure` 与 pi 依赖；所有 `@earendil-works/*` 收口在 `infrastructure/pi/sdk/pi-sdk.ts` 且禁止 `as unknown as` |
| Agent Backend & 迁移 | ✅ | 默认 `PiAgentBackend` + 非产品化 `OpenAICompatibleAgentBackend` 共同通过一致性测试；支持 `di.agent-migration` v1 有界会话迁移 |
| 渠道身份与初始化 | ✅ | `(platform, channelInstanceId, platformUserId)` 映射不可变 `userId`；飞书首次 `/init <账号名>`，重复 `/init` 返回友好提示 |
| 会话范围与并发 | ✅ | 按 `user + ConversationScope`（私聊/群聊/话题）隔离 runtime、历史与队列；默认每用户排队上限 8（可配 1–100）；`/abort` 绕过队列立即中止 |
| 轻量单进程模式（`none`） | ✅ | 跨平台（Linux/macOS）；`read/edit/write` 限制在用户 Home 内（防路径穿越与符号链接逃逸）；Shell 与 Extension 继承宿主权限 |
| Linux 系统用户隔离（`os-user`） | ✅ | 每用户自动映射独立 Linux 账号与 `0700` 家目录；`setpriv` 降权 `di _worker`（fail-closed 禁 `uid=0`）；`GlobalProviderProxy` 零密钥流式注入（含 64 MiB 上限）；支持 `bind-os` |
| 跨渠道自动身份合并 | 🟡 | 已预留 `unionId` 字段；当前仅支持管理员显式 `user merge`（不自动合并目录文件） |

---

## 二、用户对话与命令能力

| 类别 | 状态 | 说明 |
|---|---|---|
| 会话控制 | ✅ | `/help`、`/new`、`/abort`、`/compact`、`/resume`、`/session`、`/name`、`/fork`、`/clone`、`/tree`、`/export`、`/import --confirm`、`/reload` |
| 模型与设置 | ✅ | `/model [--default]`、`/thinking [--default]`、`/scoped-models`、`/settings`（仅开放真实消费项） |
| 个人 Provider 与认证 | ✅ | `/provider`（含 `/login`、`/logout` 别名）、`auth`（OAuth / Device Code / API Key 无回显）、`logout`、`add`、`edit`（🟡 暂未开放高级 headers/compat 字段）、`remove`、`reset` |
| 动态资源、人格记忆与直接 Shell | ✅ | 内置渐进式使用指南技能 `di-guide` 与可选 `personal-assistant` 模板预设（`SOUL.md`/`USER.md`/`MEMORY.md`、`/soul`、`/remember`、`/skill:memory-curate`、`soul-memory.js`）；自动加载用户家目录 Prompt Template、`/skill:name`、Extension 命令；支持 `!command`（入上下文）与 `!!command`（记日志不入上下文） |
| 内置可选浏览器能力 | ✅ | 默认关闭（零默认税）；纯 TS 轻 CDP 引擎（`browser_open`/`snapshot`/`act`/`screenshot`/`eval`），支持本机无头 Chromium（`os-user` 下降权独立 UID + 3 分钟空闲回收 + 工作区本地 HTML 受限预览）与远程 CDP（每用户独立 `BrowserContext`、凭据留控制面）；截图复用统一 `deliver_file` 外发确认 |
| TUI 专属命令 | 🚫 | `/copy`、`/hotkeys`、`/quit`、`/trust` 不适用于远程服务渠道，明确不伪造 |

---

## 三、部署入口与渠道能力

| 能力 | 状态 | 说明 |
|---|---|---|
| 唯一 `di` 入口与单文件分发 | ✅ | 含 `setup`、`service`、`channel`、`admin`、`ask`、`doctor`、`info`、`uninstall`、`init`、`daemon`；Bun 单文件构建 + GitHub Actions CI & 三平台自动 Release + `scripts/install.sh` 一键安装升级 |
| 后台服务托管 | ✅ | `di service install/start/status/logs/reload/restart/stop/uninstall`（Linux 默认系统级 `systemd`，macOS 默认 `launchd`）与本机默认 `dataDir` 记忆 |
| 一次性 CLI（`di ask`） | ✅ | daemon 运行时自动经本地 Unix Socket 控制面复用到隔离 Worker 与全局模型代理，未运行时本地执行；独立 Session（支持 `--user`、`--no-session`、`--json`、`--model`、`--thinking`、`--file`、stdin、TTY 认证续接）；出站附件写出 ⏳ |
| 飞书多机器人 | ✅ | 多实例 WebSocket（`feishu` / `lark`）与每实例独立去重缓存、`SIGHUP` 增量热重载、角色画像、重复 `App ID` 全链路拦截、Card 2.0 流式回复与长文分卡、底部纯图标停止（`stop_outlined`）与 Markdown 原文导出（`cloud-download_outlined`）、群聊/话题隔离、图片/文件收发与外发确认 |
| 其他渠道（Slack / Discord / Web） | ⏳ | `PlatformAdapter` 协议已就绪，具体 Adapter 留待后续需求 |

---

## 四、管理员能力

CLI 与飞书 `/admin` 共享唯一 `AdminService`（全局密钥写入限定在本地 CLI）：

| 命令 | 状态 | 说明 |
|---|---|---|
| `model list / default [--clear]` | ✅ | 全局模型目录与默认模型管理 |
| `provider list / add / override / remove / add-model / remove-model` | ✅ | 全局自定义/内置覆盖与热刷新 |
| `auth list / set / remove` | ✅ | 本地 CLI 无回显 / `--stdin` / `--from-env` 写入 `0600` 全局 `auth.json` |
| `user list / enable / disable / merge` | ✅ | 状态管理（禁用时立即中止 runtime/worker）与身份合并 |
| `user rename / unbind / bind-os / add-os` | ✅ | 账号改名、解绑重初始化、绑定宿主机已有 Linux 用户与直接为 Linux 用户建号 |
| `grant / revoke` | ✅ | 管理员授权与撤销（CLI `di admin grant` 与飞书 `/admin grant` 统一） |
| `runtime list / abort / invalidate` | ✅ | 飞书 `/admin runtime ...` 实时运维常驻 daemon 的活动会话与隔离 Worker |
| 删除/归档用户目录 | ⏳ | 当前所有解绑/移除均保留历史家目录防止误删 |

---

## 五、安全边界与长期演进

### 已实施的防护边界

- **入站与外发**：附件数量（5）/ 单文件（20 MiB）/ 总大小（30 MiB）/ MIME 魔数双重校验；工作区文件外发必须由用户明确确认（单次有效、绑定用户与摘要校验），禁止静默外发。
- **凭据控制面**：渠道密钥仅存 `0600` `daemon.env` 或环境变量；API Key / OAuth 走独立密码输入面，不进入聊天消息或日志；`os-user` 模式下全局 API Key 永不进入用户进程。
- **模型发现边界**：`/provider add` 与管理端自动发现默认拒绝私网/回环地址和重定向（本地 Ollama 需管理员显式 `--allow-private`）。
- **浏览器执行边界**：仅允许 `http://`/`https://` 与本用户受限工作区静态预览源，硬拦截 `file://`/`javascript:`/`chrome://`；默认 `allowPrivateNetwork = false` 拦截私网段与云 Metadata（含 3xx 重定向与页面内请求）；`local` 模式在 `os-user` 降权 UID 下运行并 3 分钟空闲回收，`remote` 模式经控制面代理并隔离 `BrowserContext`。
- **多用户执行隔离**：
  - `os-user` 模式：Linux 内核级 UID/GID 与 `0700` 家目录隔离，跨用户文件与控制面凭据不可访问；仍共享宿主机内核、网络与 `/tmp`。
  - `none` 模式：仅 `read/edit/write` 受用户 Home 限制，Shell 与 Extension 共享 daemon 宿主权限（仅限个人或受信小团队）。

### 公开服务 / 规模化阶段再引入（非当前单机基线）

- 容器 / 微虚拟机级强多租户沙箱（隔离内核、网络与 `/tmp`）；
- 时间窗口限流、token/费用与磁盘配额、会话/附件自动清理归档；
- 结构化监控指标、Trace 与安全审计日志；
- SQLite / 数据库存储与多 daemon 集群一致性；
- 独立 Web 管理控制台与桌面客户端。
