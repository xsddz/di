# Linux 系统用户隔离模式（`os-user`）

本文说明 Linux 专用运行模式 `isolation.mode = "os-user"` 的进程模型、安全不变量与运维方式。

---

## 一、设计核心：控制面与执行面分离

DI 的用户空间结构与 Linux 家目录 1:1 同构：

```text
isolation.mode = "none"              isolation.mode = "os-user"
{DATA_DIR}/homes/{userId}/           /home/di_<shortId>/   (chmod 0700, 属主 di_<shortId>)
├── .pi/agent/                       ├── .pi/agent/
└── workspace/                       └── workspace/
```

将控制面与用户执行面拆分为独立进程后，DI 直接继承 Linux 内核的多用户权限体系：

```text
┌────────────────────────────────────────────────────────────────────┐
│  di daemon（控制面 · systemd root 调度，不执行任何用户代码）         │
│  ├── 飞书多实例 WebSocket / 身份映射 / 确认流                       │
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

## 二、安全不变量

1. **强制降权与 Fail-Closed**：
   - 控制面通过 `setpriv --reuid=<uid> --regid=<gid> --clear-groups --no-new-privs` 拉起 Worker；
   - `di _worker` 启动前再次自检当前 `uid`、`gid` 与附加组，发现 `uid === 0`、组包含 `0` 或与预期不符时立即以退出码 `77` 拒绝启动；
   - 传递给 Worker 的环境变量白名单仅包含 `HOME`、`USER`、`LOGNAME`、`SHELL`、`PATH`、`LANG`、`TERM`，不透传控制面任何凭据环境变量。
2. **内核级文件隔离**：
   - 自动创建的 Linux 账号密码锁定（不可直接密码登录），家目录权限强制 `0700`，跨用户文件与 `/var/lib/di/config/*`（`auth.json`、`daemon.env`、`users.json`）均由内核拦截（`EACCES`）；
   - 控制面不以 `root` 直接读写用户家目录，附件写入、工作区列表与文件外发读取全部经由目标用户 UID 的 Worker 执行。
3. **全局 API Key 零暴露代理（`GlobalProviderProxy`）**：
   - 仅监听 `127.0.0.1` 随机端口，为每个活跃用户签发独立临时 Token；
   - Worker 仅收到脱敏后的内存全局配置快照（所有全局 Provider `baseUrl` 指向本地代理）；
   - 请求体默认限制 64 MiB（超限返回 HTTP `413`），支持流式 SSE 透传与客户端断连/背压即时中止；用户禁用或 Worker 销毁时立即吊销 Token 并中止在途上游请求。
4. **已知共享边界**：
   - 各用户仍共享宿主机内核、网络栈与 `/tmp`；面向公网不可信陌生人的强多租户场景仍需容器或微虚拟机沙箱。

---

## 三、配置与运维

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
|---|---|---|
| `mode` | `"none"` | `"none"` 或 `"os-user"`（仅 Linux 支持） |
| `userPrefix` | `"di_"` | 自动创建 Linux 用户名前缀（防与系统账号冲突） |
| `homeBaseDir` | `"/home"` | 自动创建的家目录父路径 |
| `group` | `"di-users"` | 统一所属主组（不存在时自动创建） |
| `shell` | `"/bin/bash"` | 用户默认 Shell（启动前校验可执行） |
| `idleWorkerTimeoutMs` | `1800000` | 空闲 Worker 自动回收时长（默认 30 分钟，范围 60s–24h） |

### 宿主机已有账号绑定与终端 `di ask` 角色执行

如果团队成员在服务器上已有自己的 Linux 账号，既可以绑定已有渠道账号（终端与飞书共享同一家目录和配置），也可以为纯终端用户直接新建绑定：

```bash
di admin user list
di admin user bind-os <userId> <linuxUsername>   # 绑定已有渠道用户
di admin user add-os <linuxUsername>             # 为纯终端 Linux 用户创建 DI 账号
```

`di daemon` 启动后会在 `{DATA_DIR}/run/control.sock` 监听本地控制面，并在 `{DATA_DIR}/run/tokens/<uid>/token`（目录 `0700`、文件 `0600`、属主为该 `uid`）按用户签发隔离令牌：

- **普通 Linux 用户直接执行 `di ask`**：自动使用本人令牌连接控制面，强制锁定为当前 Linux 用户对应的 DI 角色（不可通过 `--user` 冒充他人），在本人 UID 的 Worker 中运行且不接触全局 `auth.json`；
- **`root` 执行 `di ask`**：可传 `--user <userId|账号名|Linux用户名|feishu:实例:openId>` 降权到目标用户的隔离 Worker 执行；不传 `--user` 时同样降权到专用非 root 的本地 CLI Linux 账号执行，绝不以 UID 0 运行 Agent 或 Shell。

### 运行前提

- Linux 宿主机，控制面服务以系统级 `systemd`（`User=root`）运行（`di setup` 与 `di service install` 在检测到 `os-user` 时自动配置）；
- 系统具备 `useradd`、`groupadd`、`setpriv`（Ubuntu / Debian / RHEL 默认自带），可通过 `di doctor` 一键检查。
