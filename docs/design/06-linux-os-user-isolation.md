# Linux 系统用户隔离模式设计（OS User Isolation）

> 状态：**已实现**（Linux 可选隔离模式 `isolation.mode = "os-user"`，与默认单进程模式 `isolation.mode = "none"` 共存）。与 [05-complete-user-home-sandbox.md](./05-complete-user-home-sandbox.md) 衔接；当前默认模式与能力清单见 [功能状态矩阵](../feature-status.md)。

## 一、背景与设计动机

DI 的逻辑用户空间结构天然与 Linux 原生用户家目录 1:1 同构：

```text
当前单目录模式（isolation.mode = "none"）     Linux 系统用户模式（isolation.mode = "os-user"）
{DATA_DIR}/homes/{userId}/                    /home/di_<shortId>/   (chmod 0700, 属主 di_<shortId>)
├── .pi/agent/                                ├── .pi/agent/        (即 pi 原生 ~/.pi/agent/)
└── workspace/                                └── workspace/        (默认 cwd、项目与 inbox/)
```

如果把 DI 用户映射为真实的 Linux 系统用户，并将该用户的全部 Agent 执行放入对应 UID 的独立进程中，可以以极低开销获得：

1. **内核级文件隔离**：家目录权限 `0700`，跨用户的 `bash` / `python` / `node` / Extension 均由 Linux 内核直接拦截（`EACCES`）；
2. **控制面凭据隔离**：用户进程无法读取 `daemon.env`（飞书 `appSecret`）、全局 `auth.json`（管理员模型 API Key）和 `users.json`；
3. **零容器开销与原生开发体验**：不需要 Docker/Podman，用户天然拥有标准 `$HOME`、本地开发工具链、Python venv / Node 工具缓存，且可配合 Linux `ulimit` / `systemd` 限制单用户资源；
4. **完全复用现有 Core 协议**：`UserSpace`、`AgentBackend` 与 `RuntimeAdministration` 已经解耦，新模式作为可选运行模式落地，不影响个人/macOS 的轻量单进程模式。

---

## 二、核心前提：为什么必须拆成“控制面 + 每用户 UID Worker”

如果只把目录建在 `/home/` 下，但所有用户仍在同一个 `di daemon` 进程中执行：

- `di daemon` 为了访问多个 `/home/*` 需要高权限（如 `root`），导致每个用户的 Shell 和 in-process TypeScript Extension 都跑在 `root` 下，安全性反而倒退；
- 即使只给 `bash` 子进程设 `uid/gid`，`pi` 通过 `jiti` 在进程内加载的用户 Extension 依然跑在 daemon 进程权限内。

因此，**真正继承 Linux 多用户隔离的充要条件是**：

1. **控制面与执行面进程分离**：`di daemon`（控制面）永远不执行用户 Shell、不加载用户 Extension、不以 `root` 直接读写用户家目录内容；
2. **每用户独立降权 Worker**：每个活跃用户按需拉起独立的 `di _worker` 子进程，以该用户的真实 Linux `UID/GID`、清空附加组（`--clear-groups`）、`NoNewPrivileges`、`HOME=/home/di_<shortId>` 运行完整的 `PiAgentBackend`；
3. **全局 API Key 经控制面本地代理注入**：全局 `auth.json` 永不暴露给任何用户进程。

---

## 三、总体架构

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  di daemon（控制面 · Linux 系统服务）                                     │
│  ├── 渠道层：飞书 WebSocket 多实例 / Card 2.0 / 回调鉴权                  │
│  ├── 身份层：IdentityService（users.json，记录 userId ↔ osUser 绑定）     │
│  ├── 编排层：CoreService / CommandService / SecretInput / 确认流          │
│  ├── 供给层：LinuxUserProvisioner（幂等创建 di_<shortId> 与 0700 家目录）  │
│  ├── 代理层：GlobalProviderProxy（127.0.0.1 流式反代，注入全局 API Key）  │
│  └── 调度层：OsUserAgentBackend（管理每用户 Worker 生命周期与 NDJSON IPC） │
└───────────────┬────────────────────────────────────────┬────────────────┘
                │ stdin/stdout NDJSON RPC                │ stdin/stdout NDJSON RPC
                │ + 临时代理 Token（每用户独立）           │ + 临时代理 Token（每用户独立）
                ▼                                        ▼
┌────────────────────────────────────┐   ┌────────────────────────────────────┐
│  di _worker (UID=di_a1b2c3d4)      │   │  di _worker (UID=di_e5f6g7h8)      │
│  HOME=/home/di_a1b2c3d4 (0700)     │   │  HOME=/home/di_e5f6g7h8 (0700)     │
│  ├── PiAgentBackend (完整 pi 1.10) │   │  ├── PiAgentBackend (完整 pi 1.10) │
│  ├── read/edit/write (内核+Home)   │   │  ├── read/edit/write (内核+Home)   │
│  ├── bash / ! / !! (本用户 UID)    │   │  ├── bash / ! / !! (本用户 UID)    │
│  ├── 用户 Extension (本用户 UID)   │   │  ├── 用户 Extension (本用户 UID)   │
│  └── 个人 auth.json (0600, 私有)   │   │  └── 个人 auth.json (0600, 私有)   │
└────────────────────────────────────┘   └────────────────────────────────────┘
```

### 为什么复用自家 `di _worker` 而不是裸接 `pi --mode rpc`

DI 的 `UserAgentRuntime` 已封装 35+ 个完整能力（模型持久化 vs 仅本次会话、思考等级、scoped models、安全白名单设置、Prompt/Skill/Extension 资源命令、`tree`、`fork`、`clone`、`compact`、费用拆分与 cache-waste 统计、交互式 OAuth/API Key 登录、`deliver_file` 确认提案等）。

将同一个 `di` 单文件二进制作为内部子命令 `di _worker` 启动，直接复用现有的 `PiAgentBackend`：

- **零功能倒退**：单进程模式支持的全部能力在隔离模式下 100% 一致；
- **零额外依赖**：仍然是单文件二进制部署，不需要在目标机额外安装 `pi` CLI；
- **强类型契约**：控制面与 Worker 之间沿用 `ports/agent/` 的稳定 DTO，升级 `pi` 时 Worker 协议完全不受影响。

---

## 四、关键机制详细设计

### 4.1 配置 Schema（`service.json`）

在 `service.json` 顶层新增可选 `isolation` 配置段，默认 `{ "mode": "none" }`，对现有配置 100% 向后兼容：

```json
{
  "agent": {
    "maxPendingOperationsPerUser": 8
  },
  "isolation": {
    "mode": "os-user",
    "userPrefix": "di_",
    "homeBaseDir": "/home",
    "group": "di-users",
    "shell": "/bin/bash",
    "idleWorkerTimeoutMs": 1800000
  },
  "channels": {
    "feishu": {
      "instances": {}
    }
  }
}
```

字段校验规则：

| 字段 | 默认值 | 约束 |
|------|--------|------|
| `mode` | `"none"` | `"none"` 或 `"os-user"`；非 Linux 平台设为 `"os-user"` 时启动直接报错 |
| `userPrefix` | `"di_"` | 须匹配 `/^[a-z][a-z0-9_-]{0,11}$/`，用于避免与系统账号冲突 |
| `homeBaseDir` | `"/home"` | 须为绝对路径 |
| `group` | `"di-users"` | 合法 POSIX 组名（`/^[a-z_][a-z0-9_-]{0,31}$/`） |
| `shell` | `"/bin/bash"` | 须为绝对路径，启动/自检校验存在且可执行 |
| `idleWorkerTimeoutMs` | `1800000` (30 分钟) | `60000` ~ `86400000` 毫秒 |

### 4.2 系统用户映射与生命周期

1. **不可变系统用户名**
   - 飞书 `/init <账号名>` 仅用于逻辑展示与平台内唯一性，**绝不直接作为 Linux 用户名**（避免中文、大写、特殊字符、改名与系统账号碰撞）。
   - 自动派生规则：对内部 `userId` 取稳定小写标识（例如 `u_a1b2c3d4` → `${userPrefix}a1b2c3d4`，超长时用 SHA-256 前 12 位 hex），确保总长度 ≤ 24 字符且严格满足 POSIX 用户名规范。
   - 在 `users.json` 的 `UserRecord` 中持久化权威绑定：
     ```ts
     osUser?: {
       username: string;
       uid: number;
       gid: number;
       homeDir: string;
       managed: boolean; // true=DI 自动创建，false=绑定既有宿主机 Linux 用户
     };
     ```
2. **幂等创建（`LinuxUserProvisioner`）**
   - 检查 `users.json` 是否已有 `osUser` 且系统仍存在该用户与匹配 UID；
   - 若尚未创建：
     1. 确保共享组存在：`groupadd --system <group>`（已存在则跳过）；
     2. 创建锁定密码的普通用户：`useradd --create-home --base-dir <homeBaseDir> --shell <shell> --gid <group> --comment "DI User <userId>" <username>`；
     3. 锁定密码登录：`passwd -l <username>`（不允许密码 SSH）；
     4. 收紧家目录权限：`chmod 0700 <homeDir>`、`chown <uid>:<gid> <homeDir>`；
     5. 校验解析到的 `uid !== 0` 且 `uid >= 100` 后原子落盘到 `users.json`。
3. **绑定宿主机已有 Linux 用户（实用增强）**
   - 个人或团队运维场景下，管理员可能已经拥有自己的 Linux 账号（如 `ubuntu` / `alice`）和现成代码仓库。
   - 提供显式管理命令：`di admin user bind-os <userId> <existingLinuxUser>`（默认拒绝 `uid === 0` 及 `< 1000` 的系统服务账号），将 DI 用户直接绑定到该真实 Linux 用户与家目录（`managed: false`，不修改其原有家目录权限或密码）。
4. **禁用与合并语义**
   - `di admin user disable <userId>`：立刻向该用户 Worker 进程组发送 `SIGTERM`（超时 `SIGKILL`），吊销其代理 Token，**不删除** Linux 用户与 `/home/di_*` 数据；
   - `di admin user merge <from> <to>`：保持现有“仅转移渠道身份绑定，不合并磁盘数据”的规则，合并后使用目标用户 `to` 对应的 `osUser`。

### 4.3 进程降权与 Fail-Closed 自检

1. **清理附加组与不可提权**
   - Linux 下优先使用 `setpriv --reuid=<uid> --regid=<gid> --clear-groups --no-new-privs -- <diExec> _worker ...`（`util-linux` 标准工具，Ubuntu/Debian/RHEL/CentOS/Alpine 默认预装），同时以 `detached: true` 建立独立进程组，便于 `/abort` 或禁用用户时通过 `process.kill(-pid, ...)` 一次性清理子 Shell 及其派生的所有孙进程。
   - **环境变量白名单（最小化注入）**：只传 `HOME`、`USER`、`LOGNAME`、`SHELL`、`PATH`、`LANG`、`TERM` 及 Worker 启动参数，**绝不继承**控制面的 `FEISHU_*`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`PI_SERVICE_*` 等环境变量。
2. **Worker 启动自检（Fail-Closed）**
   - `di _worker` 在进入任何用户逻辑前校验：
     - 若要求隔离（`--expect-uid <uid> --expect-gid <gid>`），必须满足 `process.getuid() === expectedUid`、`process.getgid() === expectedGid`、`process.getuid() !== 0` 且附加组不包含 `0`（root 组）；
     - 任一条件不满足立即以退出码 `77` 终止进程，绝不降级继续执行。
3. **杜绝控制面读取用户家目录的符号链接攻击（TOCTOU）**
   - 家目录初始化（`.pi/agent/*`、`workspace/inbox/`）、实例角色模板同步（`applyInstanceProfile`）、飞书入站附件写入 `inbox/`、以及 `deliver_file` 文件读取与 SHA-256 计算，**全部在降权后的 `di _worker` 内以该用户 UID 完成**；
   - 控制面只校验附件大小上限（≤ 20 MiB）、管理确认 Token 和向飞书上传。即使恶意用户在工作区构造指向 `/etc/shadow` 或 `/var/lib/di/config/auth.json` 的符号链接，Linux 内核也会直接拒绝 `di _worker` 读取。

### 4.4 全局模型代理（`GlobalProviderProxy`）— 零密钥暴露

解决“管理员配置了全局 API Key，但不能让用户 Shell 偷看全局 Key”的核心难题：

1. **本地监听与每用户临时 Token**
   - 控制面启动仅绑定 `127.0.0.1` 随机空闲端口的 HTTP 反向代理；
   - 为每个活跃用户签发高熵随机临时 Token（256-bit hex），随 Worker 启动消息通过 stdin（**而非命令行参数，避免 `ps aux` 泄漏**）送入 Worker 内存，仅对应该用户的有效生命周期，禁用或退出立即吊销。
2. **脱敏全局模型快照**
   - 控制面读取管理员的全局 `models.json` + `auth.json` + 内置可用模型列表，在内存中生成一份**不含任何真实 API Key** 的全局模型定义快照发送给 Worker；
   - 所有依赖全局凭据的 Provider，其 `baseUrl` 被重写为 `http://127.0.0.1:<port>/v1/<providerId>`，凭据占位符为该用户的临时代理 Token；
   - 用户通过 `/provider` 或 `/login` 自配的个人供应商仍直接连真实上游 `baseUrl`，凭据保存在该用户 `0600` 的 `~/.pi/agent/auth.json` 内，彼此互不干扰。
3. **流式透传与协议适配**
   - 代理收到 `http://127.0.0.1:<port>/v1/<providerId>/<restPath>` 请求时：
     1. 校验请求头/查询参数中的临时 Token 是否对应活跃且未禁用的用户；
     2. 移除临时 Token 与 hop-by-hop 头，按目标 Provider 协议与控制面 `ModelRuntime.checkAuth(providerId)` 注入真实上游认证头（`Authorization: Bearer ...`、`x-api-key`、`x-goog-api-key` 等）；
     3. 流式转发请求体与上游 SSE 响应流（支持客户端中止联动 `AbortController`），不落盘请求体，不打印任何密钥。
   - 当管理员通过 `di admin` 更新全局模型或 Key 时，控制面热刷新代理路由与快照版本号，并通知活跃 Worker 刷新全局模型快照，用户无需重启即可生效。

### 4.5 控制面 ↔ Worker NDJSON 协议

使用单行 JSON（NDJSON）通过 stdin/stdout 双向全双工通信（stderr 专用于 Worker 诊断日志并由控制面打上 `[worker:<userId>]` 前缀转发）：

- **请求/响应**（控制面 → Worker → 控制面）：
  - `init`：下发 `userId`、`homeDir`、脱敏全局模型快照与代理地址/临时 Token（不经命令行参数）；
  - `userSpace.*`：`ensureHome`、`applyInstanceProfile`、`saveInboxAttachment`、`listWorkspaceFiles`、`readWorkspaceFileForDelivery`；
  - `runtime.*`：完整映射 `UserAgentRuntime` 的方法（携带 `conversationScope` 与 `preferredDefaultModel`）；
  - `provider.*`：完整映射 `ProviderManagement` 的个人供应商管理（保证读写 `~/.pi/agent/models.json` 也在用户 UID 内完成）；
  - `globalConfig.refresh`：管理员更新全局模型/凭据后推送新快照；
  - `shutdown`：优雅 `dispose()` 并退出。
- **服务端推送事件**（Worker → 控制面）：
  - `progress`：流式回复文本快照（对应 `onProgress`）；
  - `auth.event`：OAuth URL / device code / 进度通知；
  - `auth.prompt`（双向回调）：Worker 请求用户输入 `secret` / `text` / `select` / `manual_code`，控制面经现有请求级安全控制面收集后返回给 Worker。
- **并发与中止**：
  - `runtime.abort` 不受普通请求串行阻塞，直接派发给 Worker 内 `PiAgentBackend.abort()`；若 Worker 卡死超限，控制面直接向进程组发送 `SIGKILL` 并自动重建干净 Worker。

---

## 五、安全边界与明确的非目标

| 风险项 | `mode = "none"`（轻量单进程） | `mode = "os-user"`（Linux 系统用户） |
|--------|-------------------------------|---------------------------------------|
| 跨用户读取代码/会话/个人 `auth.json` | 仅文件工具拦截，Shell/Extension 可绕过 | **内核 `0700` + UID 强隔离** |
| 用户进程读取飞书 `appSecret` / `daemon.env` | Shell/Extension 可读取 | **内核权限 + 环境变量白名单强隔离** |
| 用户进程读取管理员全局 LLM API Key | Shell/Extension 可读取 | **本地代理隔离，密钥永不进用户进程** |
| 单个用户进程失控（如死循环/子进程残留） | 可能影响共享 daemon 稳定性 | **独立进程组，可按用户精准中止/回收** |
| 宿主机共享内核 / localhost 内网服务 / `/tmp` | 共享 | 仍共享（需容器/netns 才进一步隔离） |
| 跨平台支持（macOS / 无 root 机器） | 完整支持 | 仅 Linux（需要 root 运行控制面） |

> 结论：`os-user` 模式面向**多人共用一台 Linux 服务器**（团队内部/公司内网/实验室/多角色隔离）提供实用、低开销、原生的真隔离；不宣称等同于面向公网不可信租户的容器或微虚拟机强沙箱。

---

## 六、分阶段实施计划

每阶段均保证 `mode = "none"` 零回归、全量测试通过且单文件二进制构建通过：

### Phase 1：配置模型、用户绑定与 Linux 用户供给器
- `apps/di/src/config/service-config.ts`：新增并严格校验 `isolation` 配置段；
- `packages/core/src/domain/identity/identity-service.ts`：为 `UserRecord` 增加可选 `osUser` 字段与 `setOsUser()` 原子更新；
- `packages/core/src/domain/userspace/user-space.ts`：支持自定义 `resolveHomeDir(userId)` 映射（默认行为不变）；
- `apps/di/src/isolation/linux-user-provisioner.ts`：实现 POSIX 用户名派生、`useradd`/`groupadd`/`passwd -l`/`chmod 0700` 幂等供给、现有用户绑定校验（拒绝 `uid === 0`）及 dry-run/mock 单元测试。

### Phase 2：全局模型认证代理（`GlobalProviderProxy`）
- `packages/core/src/infrastructure/pi/config/global-provider-proxy.ts`：实现 `127.0.0.1` 流式 HTTP 反向代理、每用户临时 Token 签发/吊销、上游 Key 注入与脱敏全局模型快照生成；
- 端到端单元测试：验证 OpenAI/Anthropic/Google 协议代理转发、SSE 流式响应、Token 校验拒绝非法请求，以及 Worker 侧完全接触不到真实 API Key。

### Phase 3：降权 Worker 子进程与 `OsUserAgentBackend`
- `packages/core/src/infrastructure/pi/worker/`：实现 NDJSON 协议编解码、Worker 入口（含 fail-closed UID/GID 检查）及 `OsUserAgentBackend`（含空闲回收、崩溃重启、并发 abort 与进程组清理）；
- `apps/di/src/commands/worker.ts`：注册内部隐藏子命令 `di _worker`；
- 兼容 `UserSpace` / `FileDeliveryService` / `PiProviderManagement` 经 Worker 代理执行用户家目录操作，确保控制面不以 `root` 读写用户目录；
- 全套 `AgentBackend` 符合性测试在独立子进程 Worker 上通过（支持在 macOS/Linux 无 root 环境下用同 UID 子进程运行全量 IPC 回归测试）。

### Phase 4：运维体验整合（`setup`、`doctor`、`service`、`admin`）
- `di setup`：在 Linux root/sudo 环境下提供“轻量单目录 vs Linux 系统用户隔离”选择；
- `di doctor`：在 `os-user` 模式下增加专项检查（Linux 平台、root 权限、`useradd`/`setpriv` 可用性、已绑定用户 `0700` 家目录校验）；
- `di service install`：检测到 `isolation.mode === "os-user"` 时自动将 systemd unit `User=` 设为 `root`（控制面专用）并清晰提示原因；
- `di admin user bind-os <userId> <linuxUser>`：支持绑定已有宿主机 Linux 账号；
- 更新 `README.md`、`docs/feature-status.md`、`docs/guides/standalone-deployment.md` 与 `SECURITY.md`。
