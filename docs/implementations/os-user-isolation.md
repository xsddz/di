# Linux 系统用户隔离实现（`isolation.mode = "os-user"`）

本文说明 Linux 多用户隔离模式如何以「控制面代理 + 每用户降权 Worker 进程」透明实现核心协议，直接继承 Linux 内核 UID/GID 与 `0700` 家目录隔离，同时保证全局 API Key 零暴露。

---

## 一、实现的协议与组件映射

`os-user` 模式无需修改 `@di/core` 的任何业务代码——它通过组合以下协议实现把单进程调用透明映射到每用户独立进程：

| 实现的协议 | 控制面实现 | 降权执行面实现 |
|-----------|-----------|---------------|
| [Agent Backend 协议](../protocols/agent-backend.md) | `OsUserAgentBackend`（`infrastructure/pi/worker/os-user-agent-backend.ts`） | `runPiWorker`（`pi-worker-host.ts`）内嵌完整 `PiAgentBackend` |
| [Provider Management 协议](../protocols/provider-management.md) | `OsUserAgentBackend` 转发 `provider.*` | `runPiWorker` 内嵌 `PiProviderManagement` |
| [管理与运维协议](../protocols/administration.md)（`RuntimeAdministration`） | `OsUserAgentBackend` 跨活跃 Worker 聚合并支持强制回收 | `runPiWorker` 执行单用户 `admin.*` |
| [用户空间驱动协议](../protocols/isolation-and-ipc.md#一用户空间-io-驱动协议userspacedriver)（`UserSpaceDriver`） | `OsUserAgentBackend` 将 `ensureHome` / `applyInstanceProfile`（含跨权限模板搬运）/ `writeInboxFile` / `listWorkspaceFiles` / `readWorkspaceFile` / `resolveWorkspaceOutputPath` 全部委派给目标 UID Worker | `runPiWorker` 以目标 UID 读写自有家目录 |
| [Worker NDJSON RPC](../protocols/isolation-and-ipc.md#二控制面--隔离-worker-协议ndjson-rpc) | `OsUserAgentBackend`（`StringDecoder` 解析、64 MiB 帧上限、`stdin` `EPIPE` 防护、异常退出清理） | `di _worker` 子命令（`apps/di/src/commands/worker.ts`） |
| [本地控制面 IPC](../protocols/isolation-and-ipc.md#三本地控制面-ipc-协议unix-domain-socket) | `LocalControlServer`（`apps/di/src/service/local-control.ts`） | 供本机 `di ask`（[CLI 渠道实现](./channel-cli.md)）统一接入 |

辅助基础设施：
- **Linux 账号供给**：`LinuxUserProvisioner`（`infrastructure/isolation/linux-user-provisioner.ts`）
- **全局密钥零暴露反代**：`GlobalProviderProxy`（`infrastructure/pi/config/global-provider-proxy.ts`）

---

## 二、控制面与执行面架构

DI 用户空间结构与 Linux 家目录 1:1 同构：

```text
isolation.mode = "none"              isolation.mode = "os-user"
{DATA_DIR}/homes/{userId}/           /home/di_<shortId>/   (chmod 0700, 属主 di_<shortId>)
├── .pi/agent/                       ├── .pi/agent/
└── workspace/                       └── workspace/
```

```text
┌────────────────────────────────────────────────────────────────────┐
│  di daemon（控制面 · systemd root 调度，不执行任何用户代码）         │
│  ├── 飞书多实例 WebSocket / LocalControlServer (control.sock)       │
│  ├── LinuxUserProvisioner（幂等创建 di_<shortId> 与 0700 家目录）   │
│  ├── GlobalProviderProxy（127.0.0.1 流式反代，注入全局 API Key）    │
│  └── OsUserAgentBackend（按需拉起每用户 Worker + NDJSON IPC）       │
└──────────────────┬───────────────────────────────┬─────────────────┘
                   │ stdin/stdout NDJSON           │ stdin/stdout NDJSON
                   │ + 每用户独立临时 Proxy Token   │ + 每用户独立临时 Proxy Token
                   ▼                               ▼
┌─────────────────────────────────┐  ┌─────────────────────────────────┐
│  di _worker (UID=di_a1b2c3)     │  │  di _worker (UID=di_e5f6g7)     │
│  setpriv --reuid --regid        │  │  setpriv --reuid --regid        │
│    --clear-groups --no-new-privs│  │    --clear-groups --no-new-privs│
│  HOME=/home/di_a1b2c3 (0700)    │  │  HOME=/home/di_e5f6g7 (0700)    │
│  完整 PiAgentBackend / Shell /  │  │  完整 PiAgentBackend / Shell /  │
│  Extension / 个人 auth.json     │  │  Extension / 个人 auth.json     │
└─────────────────────────────────┘  └─────────────────────────────────┘
```

直接复用同一个 `di` 单文件作为内部子命令 `di _worker`，零额外依赖且保留 100% 与单进程模式一致的 pi 能力。

---

## 三、安全不变量

1. **强制降权与 Fail-Closed**：
   - 控制面通过 `setpriv --reuid=<uid> --regid=<gid> --clear-groups --no-new-privs` 拉起 Worker；
   - `di _worker` 启动前再次核验真实 `uid`、`euid`、`gid`、`egid` 与附加组，发现 `0` 或与预期不符立即以退出码 `77` 拒绝启动；
   - 传给 Worker 的环境白名单仅含 `HOME`、`USER`、`LOGNAME`、`SHELL`、`PATH`、`LANG`、`TERM`，绝不透传控制面凭据。
2. **账号与目录防提权**：
   - `LinuxUserProvisioner` 拒绝 `uid <= 0`、`gid <= 0` 与 `nobody (65534)`；创建前校验 `homeBaseDir` 存在；对宿主机已有同名账号先校验 `uid >= 1000`、位于 `homeBaseDir` 内且无绑定冲突，且 `lstat` 确认非符号链接后才执行 `chown`/`chmod 0700`；
   - `LocalControlServer` 保持 `run/tokens/<uid>/` 目录归 root (`0711`)，仅内部 `token` 文件属主为目标用户 (`0400`) 且经暂存文件原子 `rename` 到位，彻底杜绝 root `rm` 时的 symlink TOCTOU；
   - 控制面绝不以 root 读写用户家目录；所有附件、模板、工作区列表与外发文件均经 `UserSpaceDriver` 由目标 UID Worker 执行。
3. **全局 API Key 零暴露代理（`GlobalProviderProxy`）**：
   - 仅监听 `127.0.0.1` 随机端口，为每个活跃用户签发独立随机 `di_px_*` 令牌；
   - Worker 仅收到脱敏内存配置快照（全局供应商 `baseUrl` 指向本地代理；个人已配置凭据或未配置全局 Key 的自定义供应商支持直连覆盖）；
   - 请求体上限 64 MiB（超限 HTTP `413`）；上游 `fetch()` 强制 `redirect: "error"` 防重定向 SSRF；转发前剥离所有认证头确保 `di_px_*` 永不外泄；支持受控全局存储自动刷新全局 OAuth 令牌与带查询串 Base URL；用户禁用或 Worker 退出时立即吊销令牌并中止上游请求。
4. **已知共享边界**：
   - 各用户仍共享宿主机内核、网络栈与 `/tmp`；面向公网不可信陌生人的强多租户场景需容器或微虚拟机沙箱。

---

## 四、配置、运维与测试守护

### `service.json` 配置段

```json
{
  "isolation": {
    "mode": "os-user",
    "userPrefix": "di_",
    "homeBaseDir": "/home",
    "group": "di-users",
    "shell": "/bin/bash",
    "idleWorkerTimeoutMs": 1800000
  }
}
```

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `mode` | `"none"` | `"none"` 或 `"os-user"`（仅 Linux 支持） |
| `userPrefix` | `"di_"` | 自动创建 Linux 用户名前缀 |
| `homeBaseDir` | `"/home"` | 自动创建家目录父路径 |
| `group` | `"di-users"` | 统一所属主组（不存在时自动创建） |
| `shell` | `"/bin/bash"` | 默认 Shell（启动前校验可执行） |
| `idleWorkerTimeoutMs` | `1800000` | 空闲 Worker 自动回收时长（60s–24h） |

### 宿主机已有账号绑定

```bash
di admin user list
di admin user bind-os <userId> <linuxUsername>   # 将已有渠道账号绑定至宿主机 Linux 用户
di admin user add-os <linuxUsername>             # 为纯终端 Linux 用户创建 DI 账号
```

运行前提：Linux 宿主机、系统级 `systemd`（`User=root`，由 `di setup` / `di service install` 自动配置）、系统具备 `useradd` / `groupadd` / `setpriv`（通过直接遍历 `PATH` 校验，不依赖 `which`）。

### 自动化测试守护

- [os-user-isolation.test.ts](../../packages/core/test/os-user-isolation.test.ts)：POSIX 用户名、幂等建号、`gid=0`/`nobody`/软链拒绝、`_worker` 退出码 `77` 与 NDJSON UTF-8/超长帧恢复；
- [os-user-worker-integration.test.ts](../../packages/core/test/os-user-worker-integration.test.ts)：端到端 Worker 子进程 + `GlobalProviderProxy` 零密钥流式代理、413 限流、302 重定向拒绝、代理令牌全剥离、多用户 PID 隔离与禁用吊销；
- [local-control.test.ts](../../apps/di/test/local-control.test.ts)：Unix Socket 本地控制面令牌鉴权、非特权角色锁定与防冒充。
