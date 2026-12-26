# CLI 渠道实现（CliAdapter · `di ask`）

本文说明本地终端一次性调用入口（`apps/di/src/channels/cli/` 与 `apps/di/src/commands/ask.ts`）如何实现渠道协议与本地控制面接入。

---

## 一、实现的协议与能力声明

- [渠道适配协议](../protocols/channel-adapter.md)（`PlatformAdapter`，`platform = "local"`，`channelInstanceId = "cli"`）
- [认证输入控制面](../protocols/secret-input.md)（交互 TTY 下无回显密码与选择/文本输入）
- [会话范围协议](../protocols/conversation-scope.md)（每次调用独立临时 `direct:cli:<uuid>` Scope）
- [本地控制面 IPC 协议](../protocols/isolation-and-ipc.md)（客户端，daemon 运行时自动接入 `control.sock`）

声明的 `PlatformCapabilities`（`apps/di/src/channels/cli/cli-adapter.ts`）：

```ts
{
  secretInput: true,
  requestInput: ["select", "text", "manual_code"],
  reply: false,
  update: false,
  richMessage: false,
  interactions: [],
  streaming: false,
  files: { receive: true, send: false },
  images: { receive: true, send: false },
}
```

---

## 二、协议映射与执行路径

### 2.1 双模式统一执行（控制面优先）

```text
di ask [prompt]
  ├─ daemon 正在运行（检测到 {DATA_DIR}/run/control.sock）
  │    └─ 读取本 UID 0400 令牌（位于 0711 控制面属主目录内）→ LocalControl IPC → di daemon → CoreService.executeAsk()
  │         └─ os-user 模式下自动路由至目标 UID 的降权 di _worker + GlobalProviderProxy（非控制面属主禁止 /admin）
  └─ daemon 未运行
       ├─ isolation.mode = "none" → 进程内组装 PiService → CoreService.executeAsk()
       └─ isolation.mode = "os-user" → 非 root 提示先启动 daemon（禁止绕过隔离直接读取全局 auth.json）
```

### 2.2 协议字段与终端行为映射

| 协议元素 | CLI 实现 | 关键约束 |
|----------|----------|----------|
| 入站文本 / 附件 | 命令行参数或 `stdin` 管道 + 多个 `--file <path>` 读取为标准 `IncomingAttachment` | 本地路径只在 CLI 侧读取并转为标准附件结构，不把宿主机路径透传给 Core |
| 会话语义 | 默认每次任务开启独立新持久化 Session（`freshSession: true` + `cli:<uuid>` Scope）；`--no-session` 走内存 Session（`ephemeral: true`） | 并发多次 `di ask` 互不覆盖、互不销毁，且不污染飞书等渠道会话 |
| 模型 / 思考覆盖 | `--model` 与 `--thinking` 仅作用于本次任务 | 严禁注入 `--default` 改写用户持久默认；模糊多匹配时严格报错 |
| 出站渲染 | 默认输出 `fallbackText ?? text` 到 `stdout`；`--json` 输出单行完整 `OutgoingMessage` JSON | 所有交互提示、进度与认证 URL 均输出至 `stderr`，确保 `stdout` 与 `--json` 绝对纯净 |
| `requestSecret` | `secret-prompt.ts`：raw mode 无回显输入，支持 bracketed paste、方向键安全忽略、Unicode 退格、长度上限与 `SIGTERM`/异常 `finally` 恢复终端状态 | 非 TTY 环境明确拒绝，绝不伪造输入或自动确认 |
| `requestInput` | `readline` 交互提示（写 `stderr`），`select` / `text` / `manual_code` 均受 `maxLength <= 1000` 限制；交互式向导额外使用 `tty-select.ts` 列表搜索组件 | 取消或关闭时归一化为清晰中文提示 |
| 出站附件 | 当前不直接写出磁盘，在 `stdout` 提示用户直接访问工作区文件 | 与 `files.send: false` / `images.send: false` 声明严格一致 |

---

## 三、模块边界与测试守护

- **边界约束**：`CliAdapter` 不复制任何命令解析、模型匹配或认证业务逻辑；全部经 `CoreService` 单一实现执行。
- **自动化测试**：
  - [cli.test.ts](../../apps/di/test/cli.test.ts)：参数、`stdin`、`--json`、`--file`、独立 Session、`--no-session` 与非 TTY 认证拒绝；
  - [local-control.test.ts](../../apps/di/test/local-control.test.ts)：控制面属主委派、普通 Linux 用户角色锁定、防冒充、禁用立即吊销令牌与 `--model`/`--no-session` 透传。
