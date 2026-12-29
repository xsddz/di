# 用户空间与进程间控制协议（UserSpaceDriver · Worker IPC · LocalControl）

本文定义 DI 在「控制面与用户执行面分离」及「本地 CLI 接入常驻控制面」场景下的三套边界契约。通过这三套契约，`@di/core` 与 `di ask` 在单进程（`none`）和 Linux 多用户隔离（`os-user`）模式下保持完全一致的业务语义，同时确保控制面绝不越权触碰用户文件、用户进程绝不触碰全局密钥。

代码真源：

- `packages/core/src/domain/userspace/user-space.ts`（`UserSpaceDriver`）
- `packages/core/src/infrastructure/pi/worker/worker-protocol.ts`（Worker NDJSON RPC）
- `apps/di/src/service/local-control.ts`（本地控制面 Unix Socket IPC）

---

## 一、用户空间 I/O 驱动协议（`UserSpaceDriver`）

当控制面以特权身份运行（如 Linux `os-user` 模式下的 `root`）时，直接读写用户家目录会引入符号链接提权与文件属主污染风险。`UserSpace` 通过可选 `UserSpaceDriver` 将所有用户目录 I/O 委派给降权执行面：

```ts
interface TemplateFilePayload {
  relativePath: string;
  dataBase64: string;
}

interface UserSpaceDriver {
  ensureHome(userId: string): Promise<void>;
  applyInstanceProfile(
    userId: string,
    profile?: ChannelInstanceProfile,
    templateFiles?: TemplateFilePayload[],
  ): Promise<void>;
  writeInboxFile(userId: string, filename: string, data: Buffer): Promise<string>;
  listWorkspaceFiles(userId: string): Promise<WorkspaceFileEntry[]>;
  readWorkspaceFile(userId: string, relativePath: string): Promise<WorkspaceFileContent>;
  resolveWorkspaceOutputPath?(
    userId: string,
    relativePath: string,
  ): Promise<{ path: string; relativePath: string }>;
  writeWorkspaceFile?(
    userId: string,
    relativePath: string,
    data: Buffer,
  ): Promise<{ path: string; relativePath: string; size: number }>;
}
```

### 约束与安全不变量

- **单一 I/O 出口**：当 `UserSpace` 注入了 `driver` 时，创建家目录、应用角色模板、写入 `inbox/`、列举/读取工作区文件及解析导出路径都**必须**经由 `driver` 在目标用户权限下执行。
- **跨权限模板搬运**：若渠道实例配置了位于控制面 `0700` 目录下的 `templateDir`，控制面读取并校验数量/单文件/总大小上限后，以 `TemplateFilePayload[]` 传给降权驱动落盘，驱动侧不得覆写已存在文件，并须校验符号链接边界。
- **符号链接与路径防逃逸**：所有相对路径必须在真实路径（`realpath`）层面校验位于目标用户 `workspace/` 或允许子目录内，拒绝悬空软链与目录软链穿透。

---

## 二、控制面 ↔ 隔离 Worker 协议（NDJSON RPC）

控制面与每用户降权子进程之间通过 `stdin` / `stdout` 传输换行分隔的 JSON（NDJSON）帧。

### 2.1 帧结构

```ts
interface SerializedError {
  message: string;
  backendCode?: BackendErrorCode;
}

type WorkerWireMessage =
  | { kind: "req"; id: string; method: string; params?: unknown }
  | { kind: "res"; id: string; ok: true; result?: unknown }
  | { kind: "res"; id: string; ok: false; error: SerializedError }
  | { kind: "event"; requestId: string; event: string; payload?: unknown }
  | { kind: "callback_req"; id: string; requestId: string; callback: string; payload?: unknown }
  | { kind: "callback_res"; id: string; ok: true; result?: unknown }
  | { kind: "callback_res"; id: string; ok: false; error: SerializedError };
```

### 2.2 传输与故障边界

- **通道职责分离**：`stdout` 专用于 NDJSON 协议帧；所有非协议日志与诊断输出必须重定向至 `stderr`。
- **UTF-8 安全与帧上限**：解析器必须使用增量 `StringDecoder("utf8")` 避免跨分片多字节字符乱码；单行默认上限 **64 MiB**，超限报错并丢弃至下一个 `\n` 保持帧同步。
- **稳定错误保真**：跨进程异常通过 `SerializedError` 还原 `BackendErrorCode`，保证上层按错误码处理的逻辑与进程内完全一致。
- **失败封闭与无挂死**：Worker 异常退出、`stdin` 触发 `EPIPE` 或 `SIGKILL` 强制回收时，控制面必须立即 reject 全部在途 RPC、清理挂起定时器并吊销该用户代理令牌，不得崩溃控制面主进程。
- **方法分组**：协议覆盖 `init` / `syncGlobalConfig` / `shutdown`、全部 `runtime.*`（对应 [Agent Backend 协议](./agent-backend.md)）、`provider.*`（对应 [Provider Management 协议](./provider-management.md)）、`admin.*`（对应 [RuntimeAdministration](./administration.md)）及 `userSpace.*`（对应 `UserSpaceDriver`）；当配置 `browser.mode = "remote"` 时，Worker 内浏览器工具经 `callback_req`（`browser.call`）委托控制面执行，确保远端 CDP 凭据与多用户 `BrowserContext` 隔离不暴露给 Worker。

---

## 三、本地控制面 IPC 协议（Unix Domain Socket）

使本地终端 `di ask` 在 `di daemon` 运行时自动复用同一套身份映射、隔离 Worker 与全局模型代理。

### 3.1 目录权限与令牌认证

| 路径 | 权限 / 属主 | 作用 |
|------|-------------|------|
| `{DATA_DIR}/` | `0711` · 控制面属主 | 允许本地用户穿越访问 `run/`，不可列举目录 |
| `{DATA_DIR}/run/` | `0711` · 控制面属主 | 允许本地用户穿越访问，不可列举 |
| `{DATA_DIR}/run/control.sock` | `0666` · Unix Domain Socket | 本地控制面接入端点 |
| `{DATA_DIR}/run/tokens/` | `0711` · 控制面属主 | 每用户令牌根目录 |
| `{DATA_DIR}/run/tokens/<uid>/` | `0711` · 控制面属主 | 允许目标用户穿越进入，禁止普通用户篡改目录或替换软链 |
| `{DATA_DIR}/run/tokens/<uid>/token` | `0400` · 属主 `uid:gid` | 256-bit 随机令牌（仅为控制面属主与 `managed: false` 显式绑定用户签发，绝不为 `di_*` 托管 Worker 签发） |

令牌写入必须先在控制面独占目录下完成暂存写盘、`chmod 0400` 与 `chown`，再原子 `rename` 到控制面属主的 `run/tokens/<uid>/token`，普通用户永不拥有目录写权限，杜绝 root `rm` 时的符号链接 TOCTOU。校验使用常量时间比对（`timingSafeEqual`）。

### 3.2 线协议帧（NDJSON，单帧上限 48 MiB）

```ts
type ClientToServerFrame =
  | {
      kind: "ask";
      id: string;
      token: string;
      targetUser?: string;
      text: string;
      attachments?: IncomingAttachment[];
      model?: string;
      thinking?: string;
      ephemeral?: boolean;
    }
  | { kind: "callback_res"; id: string; ok: true; value: string }
  | { kind: "callback_res"; id: string; ok: false; error: string };

type ServerToClientFrame =
  | { kind: "progress"; progress: OutgoingProgress }
  | { kind: "callback_req"; id: string; callback: "request_secret"; request: SecretInputRequest }
  | { kind: "callback_req"; id: string; callback: "request_input"; request: RequestInputRequest }
  | { kind: "result"; ok: true; message: OutgoingMessage }
  | { kind: "result"; ok: false; error: string };
```

### 3.3 身份授权规则

- **非特权用户**：仅为 `managed: false`（管理员经 `bind-os` / `add-os` 显式授权的真实宿主机用户）签发令牌，绝不为 `di_*` 自动托管 Worker 账号签发；令牌严格绑定到该 Linux UID 对应的唯一 DI 账号；禁止通过 `targetUser` 冒充他人，且禁止经本机控制面执行 `/admin`；外部 CLI 禁用、解绑、合并或改绑时，`users.json` 监听立即吊销令牌并终止在跑 runtime/Worker。
- **控制面属主（如 `root`）**：可指定 `targetUser` 委派到任意目标用户（按其隔离 Worker 降权执行）；未指定时使用本地 CLI 账号。
- **双向控制面透传**：流式进度（`progress`）与认证回调（`request_secret` / `request_input`）沿同一连接双向复用，客户端断开或服务端关停时须主动回收活跃 Socket。

---

## 四、模块实现

- **Linux 隔离执行与 Worker 实现**：[Linux `os-user` 隔离实现](../implementations/os-user-isolation.md)
- **CLI 客户端实现**：[CLI 渠道实现](../implementations/channel-cli.md)
