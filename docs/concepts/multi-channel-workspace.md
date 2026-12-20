# 多渠道统一用户工作台（Gateway API · Web · App）

本文定义 DI 在「一个 Linux / DI 用户 ↔ 多个接入渠道」模型下的演进方案：无论用户通过**飞书、终端 `di ask`、Web 浏览器还是移动端 App** 接入，只要登录或绑定为同一个 DI 用户，进入的就是同一个系统用户工作台（同一个 `userId`、同一个 `os-user` 降权 Worker、同一份家目录与配置）。

> **当前状态**：规划与设计方案（未实现代码）。当前已落地的渠道为飞书与终端 `di ask`（见 [功能与安全边界矩阵](../feature-status.md)）。

---

## 一、统一架构模型

```text
飞书机器人 (WebSocket) ─────────┐
终端 di ask (control.sock) ─────┼──► IdentityService (N:1) ──► 唯一 userId (1:1 Linux 用户)
Web 浏览器 (HTTP + SSE) ────────┤                                  │
App / 桌面客户端 (HTTP + SSE) ──┘                                  ▼
                                                        OsUserAgentBackend
                                                 ┌────────────────┴────────────────┐
                                                 ▼                                 ▼
                                       di _worker (目标 UID)             GlobalProviderProxy
                                       ├── /home/<user>/workspace/       (127.0.0.1 零 Key 暴露)
                                       └── /home/<user>/.pi/agent/
```

核心设计约束：

1. **后端单一化**：Web 端与 App 端共用一套标准 **Gateway API（HTTP + SSE）**，作为 `di daemon` 的可选接入面直接调用 `CoreService`，不维护平行业务逻辑。
2. **协议复用**：对话流式进度（`OutgoingProgress`）、结构化交互（`picker` / `confirmation` / `actions`）与独立秘密输入控制面（`requestSecret` / `requestInput`）完全复用现有稳定协议（见 [结构化交互协议](../protocols/interaction.md) 与 [认证输入控制面](../protocols/secret-input.md)）。
3. **隔离不降级**：Web/App 的文件浏览、上传下载、对话与命令执行全部继续经由目标用户 UID 的 `di _worker` 完成；控制面不直接以 `root` 读写用户家目录，全局 `auth.json` 永不暴露。

---

## 二、身份登录与跨渠道关联

`IdentityService` 已将 `users`（不可变 `userId` + 1:1 `osUser`）与 `identities`（多渠道身份）解耦。多端接入需要补齐**登录态签发**与**跨渠道绑定**：

| 接入方式 | 适用场景 | 机制与安全约束 |
|---|---|---|
| **飞书一键登录（推荐默认）** | 已有飞书用户的个人 / 团队 | 在飞书私聊发送 `/web` 获取短时一次性登录 Ticket（如 3 分钟有效、单次消费、绑定 `userId`）；浏览器打开即换取登录态并天然进入同一 Linux 用户工作台，无需额外密码 |
| **独立账号 / OAuth / OIDC** | 纯 Web/App 用户或企业 SSO | 支持飞书 OAuth、通用 OIDC 或本地账号登录；首次登录创建/关联 `userId`（`os-user` 模式下自动供给对应 Linux 账号或由管理员 `bind-os` 绑定已有账号） |
| **跨渠道一次性绑定码** | 合并不同渠道身份 | 已登录用户在任一渠道生成短时绑定码，在另一渠道确认后将两个身份归并到同一 `userId`（避免误合并数据） |

会话凭据边界：

- **Web 端**：使用 `HttpOnly`、`Secure`、`SameSite=Lax` Cookie 存储服务端可吊销 Session ID，并对变更请求校验 `Origin` / CSRF。
- **App / 第三方客户端**：使用短期 Access Token + 轮换式可吊销 Refresh Token（`Authorization: Bearer <token>`）。
- **即时失效**：管理员执行 `di admin user disable <userId>` 或用户主动登出时，立即吊销该用户全部 Web/App 会话与本地令牌。

---

## 三、统一 Gateway API 契约（草案）

所有接口由 `di daemon` 可选启用（`service.json` 中 `gateway.enabled = true`，默认监听 `127.0.0.1`，公网访问须经 Nginx / Caddy 终结 TLS）。

### 3.1 认证与当前用户

| 方法与路径 | 说明 |
|---|---|
| `POST /api/v1/auth/ticket/exchange` | 用飞书 `/web` 签发的一次性 Ticket 换取 Web Cookie 或 App Token |
| `POST /api/v1/auth/logout` | 吊销当前登录态 |
| `GET /api/v1/me` | 返回当前 `userId`、显示名、绑定渠道、绑定 Linux 用户名、默认模型与能力集 |
| `POST /api/v1/auth/bind-code` | 生成跨渠道绑定码（供在另一渠道确认绑定到当前 `userId`） |

### 3.2 会话线程与实时对话

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/threads` | 列出当前用户的会话线程（支持按 `web` / `feishu` / `cli` 筛选） |
| `POST /api/v1/threads` | 创建新的独立 Web/App 对话线程（映射为 `ConversationScope { kind: "direct", id: "web:<threadId>" }`） |
| `GET /api/v1/threads/:id/messages` | 分页拉取指定线程历史消息（用于页面刷新与多端同步回放） |
| `POST /api/v1/threads/:id/messages` | 发送文本/附件并建立 **SSE** 事件流：持续推送 `progress`（正文、工具执行阶段、深度思考状态）、`auth_request`（`requestSecret`/`requestInput` 弹窗事件）与最终 `result`（`OutgoingMessage`） |
| `POST /api/v1/threads/:id/abort` | 立即中止当前线程的生成或命令执行 |
| `POST /api/v1/threads/:id/interactions` | 回传结构化交互 `{ action, value }`，直接转发 `CoreService.handleInteraction()` |
| `POST /api/v1/auth-inputs/:requestId` | 提交或取消进行中的 `requestSecret` / `requestInput`（经独立控制面消费，不进入消息历史或日志） |
| `GET /api/v1/threads/:id/tree` | 返回当前线程的会话分支树节点，供 Web/App 直接做分支可视化与切换 |

### 3.3 工作区文件与个人配置

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/workspace/files` | 列出用户工作区文件（经目标用户 UID 的 Worker 执行） |
| `GET /api/v1/workspace/files/download?path=...` | 校验路径与符号链接边界后流式下载工作区文件 |
| `POST /api/v1/workspace/files/upload` | 上传文件到用户工作区 `inbox/`（大小、类型与总数限制与现有渠道一致） |

---

## 四、跨端会话协同语义

沿用 [Conversation Scope](./conversation-scope.md) 的隔离底线，同时改善多端体验：

- **100% 共享（跨渠道实时一致）**：用户 `workspace/` 文件、个人模型与默认设置（`settings.json`）、个人供应商与凭据（`auth.json`）、Skills / Prompt Templates / Extensions。
- **按线程独立隔离**：
  - Web/App 每个新建对话拥有独立 `ConversationScope`（`direct:web:<threadId>`），左侧可同时维护多个主题对话、互不串台；
  - 飞书群聊与群话题继续独立隔离，不自动混入个人私聊上下文；
  - Web/App 的会话列表支持按渠道查看历史记录，并允许用户显式接续自己私聊渠道（如飞书私聊）的会话。

---

## 五、分阶段落地路线

1. **阶段 1 · Gateway API 底座**
   - 在 `service.json` 增加 `gateway` 配置段（默认关闭，仅监听本机）；
   - 实现 HTTP + SSE Gateway、飞书 `/web` 一次性免密登录 Ticket 与 Session/Token 鉴权；
   - 补齐线程列表、历史消息回放、SSE 流式对话、交互回传与工作区文件接口的集成测试。
2. **阶段 2 · 内置轻量 Web 工作台**
   - 随 `di` 分发极简静态 Web UI（零额外运行时依赖）；
   - 提供多会话侧栏、流式问答（带工具调用折叠与停止按钮）、原生渲染 `picker`/`confirmation`/`actions`、工作区文件树预览与上传下载、个人模型与设置面板。
3. **阶段 3 · App / 桌面客户端延伸**
   - 直接复用阶段 1 的 Gateway API 与 Refresh Token 鉴权；
   - 优先支持移动端响应式 / PWA，后续接入原生 iOS/Android 或桌面客户端无需重写服务端；
   - 补齐可视化会话分支树（`/tree`）与工作区终端输出视图。
