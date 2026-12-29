# 浏览器 CDP 引擎与 Pi 工具实现

本文说明 DI 内置可选浏览器能力的默认实现：零外部 npm 依赖的纯 TypeScript CDP 客户端与管理器（`packages/core/src/infrastructure/browser/`），以及面向 `pi` 运行时的工具封装（`packages/core/src/infrastructure/pi/agent/pi-browser-tools.ts`）。

---

## 一、实现的协议与模块拆分

实现 [Browser 能力协议](../protocols/browser.md)（`BrowserPort`），并零依赖兼容 Node 24 与 Bun 单文件编译：

| 模块文件 | 职责 |
|---|---|
| `infrastructure/browser/cdp-client.ts` | 纯 Node.js/Bun RFC 6455 WebSocket + CDP JSON-RPC 客户端（支持 `ws://`/`wss://`、HTTP `/json/version` 自动解析、`Authorization: Bearer` 鉴权头、>64KB 64 位长度帧解码、分片续帧、Ping/Pong 与 32 MiB 单消息上限） |
| `infrastructure/browser/chromium-launcher.ts` | 跨平台探测宿主机 `chrome-headless-shell` / `chromium` / `google-chrome`、构造纯净环境变量、随机调试端口（`--remote-debugging-port=0`）、Linux 容器受限 userns 时自动单次回退 `--no-sandbox`、独立进程组清理（`SIGTERM` → `SIGKILL`）及 `diagnoseBrowserEnvironment`（含 Linux `fc-list :lang=zh` 中文字体检测） |
| `infrastructure/browser/workspace-preview-server.ts` | 绑定 `127.0.0.1` 随机端口 + 32 位随机前缀令牌的按需只读静态预览服务，逐段 `lstat` + `realpath` 严格限定在单用户 `~/workspace/` 内，支持现代 HTML/CSS/ES Module/JS 与 `Cache-Control: no-store` |
| `infrastructure/browser/network-guard.ts` | 协议白名单、`isPrivateIpAddress`（IPv4/IPv6/IPv4-mapped IPv6/Metadata）与工作区预览源精确前缀放行 |
| `infrastructure/browser/snapshot-extractor.ts` | 在页面内遍历可见可交互 DOM（含开放 Shadow DOM）分配临时 `data-di-ref="e1".."e120"` 并格式化为低 Token 紧凑文本（默认上限 10 KB） |
| `infrastructure/browser/cdp-browser-manager.ts` | 实现 `BrowserPort`：每用户串行队列、CDP `Fetch.enable` 网络拦截、每用户默认最多 3 标签页 LRU 淘汰、默认 3 分钟空闲自动关闭 Chromium（保留磁盘 Profile）、整页截图高度限幅（12,000px）与多模态预览图大小控制（≤ 1.5 MiB） |
| `infrastructure/pi/agent/pi-browser-tools.ts` | 通过 `pi-sdk.ts` 的 `defineTool` 注入 5 个精简工具 |

---

## 二、5 个 Pi 工具映射与飞书截图闭环

仅当 `profile.browserEnabled ?? browser.enabled` 为 `true` 时，在 `PiAgentBackend.runtimeFactory()` 中向会话注入以下 5 个工具（运行期切换实例开关会通过 `entryConfigParts` 自动重建工具列表并保留会话）：

| 工具名 | 对应 `BrowserPort` | 关键行为 |
|---|---|---|
| `browser_open` | `open()` | 打开 `http(s)://` 网址或工作区相对 HTML 路径（如 `demo.html`、`dist/index.html`），返回标题、脱敏地址与首屏快照 |
| `browser_snapshot` | `snapshot()` | 支持 `interactive`（`@eN` 控件列表 + 摘要）与 `text`（更长正文）两种模式 |
| `browser_act` | `act()` | `click` 走真实鼠标事件（`Input.dispatchMouseEvent`），`fill` 通过原生 setter + `input`/`change` 事件兼容 React/Vue 受控组件，`press` 走 `Input.dispatchKeyEvent` |
| `browser_screenshot` | `screenshot()` | 经 `UserSpace.writeWorkspaceFile()` 原子保存 PNG 至 `~/workspace/screenshots/`；当前模型支持 `image` 输入且未启用 `blockImages` 时直接内联返回图片供视觉查看；发回飞书聊天统一由模型调用现有 `deliver_file` 触发确认卡片 |
| `browser_eval` | `evaluate()` | 短超时执行页面 JS 表达式或语句体，截断返回 JSON/文本结果 |

---

## 三、`none` 与 `os-user` 双模式执行路径

| 组合 | 浏览器进程与网络控制位置 | 隔离与密钥边界 |
|---|---|---|
| `none` + `local` | 守护进程内按用户启动 Chromium，Profile 位于 `{dataDir}/homes/{userId}/.cache/di/browser-profile/` | 复用宿主机进程权限；不同用户拥有独立 Profile 与预览服务 |
| `os-user` + `local` | `BrowserConfig` 随 `WorkerInitParams` 下发，Chromium 直接在降权 `di _worker` 内以该用户真实 UID/GID 启动 | 内核级 UID/GID + `0700` Profile 与工作区隔离；Worker 退出或空闲 3 分钟自动清理 Chromium 进程组 |
| `os-user` + `remote` | 远端 `cdpUrl` 与 `cdpAuthToken` 留在控制面，由控制面 `CdpBrowserManager` 统一连接；Worker 内工具经 `callback_req`（`browser.call`）回调控制面 | 远端 CDP 凭据永不进入 Worker；控制面为每用户创建独立 `Target.createBrowserContext({ disposeOnDetach: true })` 隔离 Cookie/Storage，截图经 `UserSpaceDriver.writeWorkspaceFile` 回写至目标用户 UID 工作区 |

---

## 四、模块边界与自动化测试守护

- **架构边界**：`infrastructure/browser/` 零 `@earendil-works/*` 与渠道 SDK 依赖，也不依赖 `infrastructure/pi/`；`pi-browser-tools.ts` 仅通过 `infrastructure/pi/sdk/pi-sdk.ts` 访问 `defineTool` 与 `ImageContent`，由 `packages/core/test/architecture.test.ts` 强制守护。
- **配置与诊断入口**：
  - `service.json` 可选顶层 `browser` 块与飞书实例 `browserEnabled` 覆盖（[service-config.ts](../../apps/di/src/config/service-config.ts)）；
  - `di admin browser status/enable/disable`、`di channel feishu add/update --browser/--no-browser/--clear-browser`、`di doctor [--probe]`（未启用时零探测、零报错）。
- **自动化测试**：
  - [packages/core/test/browser.test.ts](../../packages/core/test/browser.test.ts)：网络与私网/Metadata 拦截、`WorkspacePreviewServer` 防穿越与软链逃逸、Mock 远端 CDP 鉴权与 >64KB 大帧及多用户 `BrowserContext` 隔离、本机真实无头 Chrome 本地 HTML+JS 交互与 PNG 截图、`PiService` + `deliver_file` 及多进程 Worker 回调闭环；
  - [apps/di/test/service-config.test.ts](../../apps/di/test/service-config.test.ts)：`browser` 配置 schema 校验、`doctor` 探测报告与 CLI 开关往返。
