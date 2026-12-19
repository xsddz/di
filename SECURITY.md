# 安全策略（Security Policy）

## 当前信任边界与适用范围

DI 提供两种运行隔离模式，请按部署场景明确选择：

- **默认轻量模式（`isolation.mode = "none"`）**：面向受信个人或受信小团队单机部署。`read` / `edit` / `write` 限制在当前用户完整 Home 内；Agent 内置 Shell、`!command` / `!!command` 与用户 Extension 运行在共享 `di daemon` 宿主进程权限与网络中，不构成不可信多租户隔离。
- **Linux 系统用户隔离模式（`isolation.mode = "os-user"`）**：面向多人共用一台 Linux 服务器。
  - 每个 DI 用户对应独立、锁定密码的 Linux 系统用户与 `0700` 家目录（默认 `/home/di_<shortId>`）；
  - 控制面 `di daemon` 仅负责渠道通信、身份映射、本地全局模型代理与 Worker 调度，绝不以 `root` 执行用户 Shell/Extension 或直接读写用户家目录；
  - 每个用户的全部对话、文件读写、Shell 与 Extension 运行在经 `setpriv --reuid --regid --clear-groups --no-new-privs` 降权的独立 `di _worker` 子进程（启动前 fail-closed 拒绝 `uid === 0`）；
  - 全局模型 API Key 仅由控制面 `GlobalProviderProxy` 在 `127.0.0.1` 流式注入，永不进入任何用户进程磁盘或环境变量；
  - 仍共享宿主机内核、网络与 `/tmp`，不可等同于面向公网不可信租户的容器或微虚拟机沙箱。
- **凭据与外发控制面（全模式生效）**：
  - 飞书等远程渠道凭据仅存放于进程环境变量或 `0600` 权限的 `{DATA_DIR}/config/daemon.env`（/ `--env-file`），绝不写入 `service.json` 或日志；
  - 全局与用户模型 API Key / OAuth 凭据通过独立受控输入面（飞书密码表单 / CLI 无回显 TTY）录入，不进入普通聊天上下文、Session 或错误日志，落盘文件默认 `0600` 权限；
  - 所有文件外发均需用户明确请求并二次确认，禁止模型静默外发工作区文件。

完整的安全边界与演进规划见 [docs/feature-status.md](./docs/feature-status.md#五安全边界与专项)、[docs/design/05-complete-user-home-sandbox.md](./docs/design/05-complete-user-home-sandbox.md) 与 [docs/design/06-linux-os-user-isolation.md](./docs/design/06-linux-os-user-isolation.md)。

## 部署安全建议

1. 使用独立的低权限系统账号运行 `di daemon`（避免以 `root` 运行）。
2. 确保 `{DATA_DIR}/config/daemon.env`、`auth.json`、`users.json` 权限为 `0600` 且仅对运行账号可读。
3. 切勿将 `data/`、`*.env`、`auth.json` 或真实凭据提交到 Git 仓库。
4. 在群聊中使用时，推荐按需将 `groupMode` 设为 `mention`（或 `disabled`），并结合飞书应用可见范围控制成员接入。

## 漏洞报告方式

如果你发现了以下安全问题（超出已知受信部署边界的缺陷）：

- 路径穿越或符号链接逃逸用户 Home 边界；
- API Key、OAuth Token、飞书 `appSecret` 等敏感凭据泄漏至日志、卡片、Session 或配置文件；
- 权限校验绕过（如非管理员越权执行 `/admin`、跨用户操作卡片回调、绕过文件外发确认）；
- 其他可导致非预期代码执行或数据泄露的缺陷。

**请勿在公开 Issue 中直接贴出可利用细节或真实凭据。** 请通过 GitHub Security Advisories（仓库页面 → `Security` → `Report a vulnerability`）私密提交报告，或在脱敏后联系仓库维护者。我们将在确认问题后尽快修复并说明影响范围。
