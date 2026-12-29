# Browser 能力协议（BrowserPort）

本文定义 DI 内置可选浏览器能力的稳定 Port。它隔离具体浏览器引擎（本机无头 Chromium / 远端 CDP / 未来其他引擎）与 Agent 工具封装，确保核心层与渠道层不感知底层浏览器实现细节。

---

## 一、边界与定位

`BrowserPort` 负责：

- 在指定用户与会话范围（`userId + scopeKey`）内打开网页或预览该用户工作区内的本地 HTML 文件；
- 输出低 Token 的紧凑页面快照（可见可交互元素引用 `@e1`、`@e2`… + 可读正文摘要 + 滚动进度）；
- 按元素引用执行标准化交互（`click` / `fill` / `press` / `select` / `scroll` / `wait` / `back` / `forward`）；
- 截取视口或整页 PNG 落盘至用户 `~/workspace/`，并可选返回压缩预览图供视觉模型直接查看；
- 在当前页面执行短超时 JavaScript 表达式抽取结构化数据；
- 按用户释放浏览器资源（`closeUser`）与全局回收（`shutdown`）。

它不负责：

- 将截图直接发回飞书或任何具体渠道（文件外发统一走现有 `FileDeliveryService` 确认协议，不设特殊绿色通道）；
- 绕过 CAPTCHA、反爬校验或人工 2FA；
- 将 Chromium 内核打包进主程序二进制，或在未启用时常驻任何浏览器进程。

---

## 二、代码真源

```text
packages/core/src/ports/browser/browser.ts
```

核心接口：

```ts
type BrowserMode = "local" | "remote";

interface BrowserPort {
  open(userId: string, scopeKey: string, target: string, options?: BrowserOpenOptions): Promise<BrowserOpenResult>;
  snapshot(userId: string, scopeKey: string, options?: BrowserSnapshotOptions): Promise<BrowserSnapshotResult>;
  act(userId: string, scopeKey: string, input: BrowserActInput): Promise<BrowserActionResult>;
  screenshot(userId: string, scopeKey: string, options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult>;
  evaluate(userId: string, scopeKey: string, script: string, options?: BrowserEvalOptions): Promise<BrowserEvalResult>;
  closeUser(userId: string): Promise<void>;
  shutdown(): Promise<void>;
}
```

---

## 三、能力开关与优先级

- **零默认税**：全局 `browser.enabled` 默认为 `false`；未启用时不得向模型暴露浏览器工具，也不得拉起任何浏览器进程。
- **实例级覆盖**：接入实例可通过 `ChannelInstanceProfile.browserEnabled`（透传至 `OpenUserRuntimeInput.browserEnabled`）按机器人实例覆盖全局开关。生效优先级：`profile.browserEnabled ?? browser.enabled ?? false`。
- **能力声明**：支持浏览器的 Agent Backend 在 `AgentBackendCapabilities.conversation.browser` 声明 `true`。

---

## 四、目标地址与工作区本地 HTML 预览语义

`open(userId, scopeKey, target)` 仅接受两类合法目标：

1. **Web URL**：完整 `http://` 或 `https://` 地址；
2. **工作区本地 HTML 文件**：工作区相对路径（例如 `demo.html`、`dist/index.html`、`./page.html`）或 `workspace://dist/index.html`。
   - **禁止**使用 `file://` 打开本地文件；
   - 实现必须将本地预览严格限制在该用户的 `~/workspace/` 普通文件范围内（拒绝父目录穿越与任何指向工作区外的符号链接），并在结果中将内部预览地址脱敏为 `workspace://<relativePath>`，不暴露内部回环令牌或端口；
   - `remote` 模式若无法安全访问宿主机本地工作区文件，必须明确拒绝并给出可读错误，不得静默降级为不安全读取。

---

## 五、安全与资源不变量

- **协议白名单**：导航仅允许 `http:` / `https:` 与本用户受限工作区预览源，**必须硬拦截** `file://`、`javascript:`、`chrome://`、`chrome-extension:` 与主文档 `data:`。
- **私网默认拒绝**：当 `allowPrivateNetwork = false`（默认值）时，必须校验 DNS 与请求拦截（覆盖 3xx 重定向与页面内子资源/Fetch），拒绝访问 `127.0.0.1`、`localhost`、RFC 1918 私网段、`169.254.169.254` 云 Metadata、CGNAT 与 IPv6 回环/ULA/链路本地地址，仅精确放行该用户自己的工作区本地预览源。
- **多用户隔离**：
  - `local` 模式在 `os-user` 下必须在目标用户降权 UID/GID 内启动浏览器，Profile 隔离于该用户私有目录（`0700`），且剥离宿主/控制面敏感环境变量；
  - `remote` 模式必须为不同用户隔离 `BrowserContext`（不得跨用户共享 Cookie/Storage），且远端 CDP 鉴权令牌不得暴露给降权用户进程。
- **截图写入与外发边界**：截图必须经 `UserSpace.writeWorkspaceFile()` 写入目标用户工作区（受 `UserSpaceDriver` 降权与 20 MiB 上限约束）；外发至聊天渠道必须复用统一文件交付确认流。
- **内存与生命周期保护**：实现必须支持独立于 Worker 的短空闲自动关闭（默认 3 分钟），并在用户被禁用、运行态失效或服务关闭时清理全部浏览器子进程组与预览服务，防止僵尸进程耗尽宿主机内存。

---

## 六、模块实现

- **默认纯 TS CDP 实现与 Pi 工具适配**：[浏览器 CDP 引擎实现](../implementations/browser-cdp.md)（`packages/core/src/infrastructure/browser/`、`packages/core/src/infrastructure/pi/agent/pi-browser-tools.ts`）
- **Linux 多进程隔离与远端控制面代理**：[Linux `os-user` 隔离实现](../implementations/os-user-isolation.md)（`OsUserAgentBackend`、`PiWorkerHost`）
