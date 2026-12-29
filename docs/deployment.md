# 部署与管理员指南

本文面向 **DI 服务部署者与管理员**，覆盖单机部署、飞书多机器人配置、模板与模型治理、成员生命周期管理、备份迁移及日常排障。

> 面向日常聊天用户的使用说明（对话、人格 Soul、长期记忆等）见 [用户使用指南](./user-guide.md)；全量命令行参数字典见 [CLI 使用指南](./cli.md)。

---

## 一、一键安装与交互配置（推荐）

目标机器无需安装 Node.js、pnpm 或 Bun（支持 Linux `x64`/`arm64` 与 macOS `arm64`）：

```bash
curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh
```

脚本自动完成：

1. 识别平台并下载对应 Release 单文件，校验 `SHA256SUMS.txt`；
2. 安装至 `/usr/local/bin/di`（无权限时回落 `~/.local/bin/di`）；
3. 首次安装进入 `di setup` 五步向导：
   - **1/5 部署方式**：选择 `os-user`（Linux 推荐）或 `none`，初始化数据目录并记住为本机默认；
   - **2/5 大模型**：配置内置 Provider 或自定义网关/本地模型（支持自动拉取 `/models` 并搜索选择默认模型）；
   - **3/5 飞书机器人**：录入 `App ID` / `App Secret`（无回显）并当场联网校验，可选一键启用内置 `personal-assistant` 人格与长期记忆模板（落盘至 `{DATA_DIR}/config/templates/personal-assistant`）；
   - **4/5 连通检查**：执行 `di doctor --probe` 与真实模型对话试跑；
   - **5/5 后台服务**：安装并启动开机自启服务（Linux 默认 `/etc/systemd/system/di.service`，macOS 默认 `launchd`），随后验证服务真实存活。

> **升级**：重新执行同一条 `curl ... | sh` 会自动替换二进制并重启已有后台服务。
> **离线安装**：在同架构机器运行 `pnpm build:binary` 生成 `dist/di`，拷贝至目标机后执行 `sh scripts/install.sh --from ./di` 或 `./di setup`。

---

## 二、飞书开放平台前置准备

在飞书开放平台（或 Lark Developer Console）创建企业自建应用：

1. **应用能力**：启用「机器人」；
2. **权限管理**：开通 IM 消息收发、读取群/私聊消息及文件/图片上传下载权限；
3. **事件与回调**：
   - 订阅方式选择 **使用长连接接收事件（WebSocket）**（无需公网域名或回调地址）；
   - 订阅事件 `im.message.receive_v1`；
   - 启用卡片回传交互 `card.action.trigger`；
4. 发布应用版本，获取 `App ID` 与 `App Secret`。

---

## 三、分步 / 自动化配置（非交互脚本适用）

适用于 CI、Ansible 或无需交互向导的场景。所有凭据文件自动写入 `0600` 权限，绝不写入 `service.json`。

### 1. 初始化数据目录

```bash
di init --data-dir /var/lib/di --save-default --no-feishu
```

### 2. 配置全局模型与 API Key

```bash
# 方式 A：内置 Provider（anthropic / openai / google / deepseek / openrouter 等）
printf '%s' "$ANTHROPIC_API_KEY" | di admin auth set anthropic --stdin
di admin model default anthropic/claude-sonnet-4-5
# 可选覆盖代理 Base URL：
# di admin provider override anthropic https://proxy.example.com

# 方式 B：自定义中转 / 本地 Ollama / vLLM
di admin provider add my-proxy https://api.example.com/v1 \
  --protocol openai-completions \
  --models gpt-4o,claude-sonnet-4-5 --reasoning --vision
printf '%s' "$PROXY_KEY" | di admin auth set my-proxy --stdin
di admin model default my-proxy/gpt-4o

# 本地模型自动发现需显式加 --allow-private
di admin provider add ollama http://127.0.0.1:11434/v1 \
  --protocol openai-completions --discover --allow-private
```

支持的 `--protocol`：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`。

### 3. 配置一个或多个飞书机器人

```bash
# 添加并校验机器人（凭据自动写入 0600 权限 daemon.env；可选 --preset personal-assistant 启用内置人格与长期记忆）
printf '%s' "$FEISHU_SECRET" | di channel feishu add default \
  --group-mode mention \
  --preset personal-assistant \
  --app-id cli_xxxxxxxxxxxxxxxx --secret-stdin --verify

# 添加带专属角色设定的第二个机器人（不同 App ID；也可传入 --template-dir 指定自定义资源目录）
di channel feishu add reviewer \
  --description "代码评审助手" \
  --group-mode mention \
  --default-model anthropic/claude-sonnet-4-5 \
  --system-prompt "专注安全边界、并发风险与测试覆盖率。" \
  --default-tools read,grep,find,ls \
  --verify
```

> 同一飞书 `App ID` 只能被一个已启用实例使用（避免多条长连接互相抢占消息）；`di setup`、`di channel feishu`、`di doctor` 与 `di daemon` 均会主动拦截重复绑定。

### 4. 自检与安装后台服务

```bash
di doctor --probe
di ask --no-session "请只回复：连接成功"

# 安装并启动开机自启服务（加 --print 可仅预览将生成的 systemd/launchd 定义）
di service install
# Linux 无 sudo 权限且使用 none 模式时，可改用当前用户级服务：
# di service install --user
```

---

## 四、管理员日常治理机制

### 1. 全局模型与用户个人配置边界

- **热刷新免重启**：运行中的 `di daemon` 会检测全局 `models.json` 与 `auth.json` 变更，在用户下一次请求时无损热刷新，无需重启服务。
- **密钥零暴露（`os-user` 模式）**：全局 API Key 与全局 OAuth 凭据仅由控制面进程读取，经本机回环代理（`127.0.0.1`）在转发时流式注入，永不写入任何用户家目录。
- **默认模型生效范围**：修改全局默认模型（`di admin model default`）或机器人默认模型（`--default-model`）**不会覆盖**已手工设定个人默认模型的用户；仅当用户此前选用的模型已从全局目录移除时，运行态才自动回退至新的默认模型。
- **用户自有供应商**：用户可在飞书私聊通过 `/provider` 接入个人供应商与凭据，配置保存在各自 `~/.pi/agent/` 下，仅对该用户生效。

### 2. 多机器人、角色提示词与模板预设治理

- **`systemPrompt` 与 `SOUL.md` 的分工**：
  - 管理员通过 `--system-prompt` / `--system-prompt-file` 设置的机器人角色提示词，由 DI 托管同步到用户 `~/.pi/agent/APPEND_SYSTEM.md`（带受管标记，随管理员修改自动更新，清空配置时自动移除）；
  - 用户通过 `/soul` 定制的个人助手人格保存在 `~/.pi/agent/SOUL.md`，两者完全解耦、互不覆盖。
- **模板预设（`--preset personal-assistant`）的 3 层更新语义**：
  1. **实例配置层（`service.json`）**：`di channel feishu update <name> --preset personal-assistant` 仅更新该实例的 `templateDir` 指向，其余配置原样保留；执行 `di service reload` 后对在线守护进程生效。
  2. **服务端模板层（`{DATA_DIR}/config/templates/<preset>/`）**：通过目录外的官方基线哈希清单（`config/templates/.manifests/<preset>.json`）区分文件状态——
     - 缺失文件自动补齐；
     - **经清单确认未被管理员手工改动过的官方文件**，重跑 `--preset`（或重跑 `di setup`）时会**自动无感更新**到当前 DI 内置版本，不产生冗余备份；
     - **存在本地定制（或升级自无清单旧版本）的差异文件**，默认**保留不覆盖**并在终端列出差异文件；如需升级至当前内置版本，执行 `di channel feishu update <name> --preset personal-assistant --refresh-preset`，会先把旧文件备份到 `config/templates/.backups/<preset>-<时间戳>/`，再原子更新为新版。
  3. **用户目录层（`~/.pi/agent/`）**：在用户下次通过该机器人发消息时懒同步，**严格“只补缺、不覆盖”**，永不覆盖用户已有的 `SOUL.md`、`USER.md`、`MEMORY.md` 或个人扩展。
- **初始工具集（`--default-tools`）**：仅在用户 `settings.json` 尚未设置 `defaultTools` 时作为初始值写入，不强行覆盖用户已有配置。

### 3. 内置可选浏览器能力（网页操作、本地 HTML 预览与截图）

DI 内置了纯 TypeScript 轻量 CDP 浏览器引擎（零 Playwright/Python 依赖，默认关闭，零默认税），支持两种运行模式：

- **本机无头模式（`mode = "local"`，适合 2GB+ VPS / macOS）**：
  - 自动探测宿主机 `chromium` / `chrome-headless-shell` / `google-chrome`（Debian/Ubuntu 建议执行 `sudo apt install -y chromium fonts-noto-cjk` 补齐中文字体避免截图乱码）；
  - `os-user` 模式下直接在用户降权 Worker 内以该用户真实 UID 启动，Profile 隔离在 `~/.cache/di/browser-profile/`；
  - 默认 **3 分钟无操作自动关闭 Chromium 进程**释放 200~400MB 内存（保留磁盘 Profile），每用户最多保留 3 个标签页；
  - **本地 HTML 预览**：模型可通过工作区相对路径（如 `demo.html`、`dist/index.html`）预览刚生成的页面，DI 会按需在 `127.0.0.1` 随机端口 + 随机前缀令牌起一只读预览服务（严格限制在用户 `~/workspace/` 内、拒绝软链逃逸，且 `file://` 始终硬拦截）；
  - 截图保存在 `~/workspace/screenshots/`，供支持视觉的模型直接查看；发回飞书聊天统一走现有 `deliver_file` 确认卡片。
- **远程 CDP 模式（`mode = "remote"`，适合 512MB~1GB 极低配小鸡）**：
  - 通过 `di admin browser enable --cdp-url <ws/http地址> [--cdp-auth-env DI_BROWSER_CDP_TOKEN]` 指向独立浏览器节点或云浏览器，本机 0 浏览器内存消耗；
  - `os-user` 模式下由控制面代理远端调用并按用户创建独立 `Target.createBrowserContext`，远程鉴权令牌绝不暴露给降权 Worker。
- **私网安全与按实例开关**：默认 `allowPrivateNetwork = false`（拦截 `127.0.0.1`、内网段与 `169.254.169.254` 云 Metadata，仅放行该用户自己的工作区本地预览源）；也可通过 `di channel feishu update <name> --browser` 仅对指定机器人开启，再用 `di doctor --probe` 实测可用性。

### 4. 成员生命周期、`os-user` 绑定与 `/admin` 权限

- **飞书成员自助开通**：新用户私聊机器人发送 `/init <账号名>` 完成注册；在 `os-user` 模式下自动创建独立 Linux 账号 `di_<短ID>`、锁定密码并分配 `0700` 家目录 `/home/di_<短ID>`。
- **宿主机已有 Linux 用户接入（终端与飞书共用空间）**：
  - 若宿主机已有开发账号（例如 `alice`）希望直接在 SSH 终端使用 `di ask`，可执行 `di admin user add-os alice` 直接建号并授权；
  - 若 `alice` 此前已在飞书 `/init` 过，可执行 `di admin user bind-os <userId> alice` 将其飞书身份绑定到该 Linux 用户，实现终端与飞书共用同一工作区与个人配置。
- **`/admin` 权限边界**：
  - 执行 `di admin grant <userId>` 后，该用户可在**飞书私聊**中使用 `/admin` 管理全局模型、用户与运行态（群聊默认禁止 `/admin`）；
  - 在本机终端执行 `di ask /admin ...` 时，仅控制面属主（通常为 `root`）允许调用管理命令，普通已绑定 Linux 用户无法通过本地控制面 Socket 提权；托管 `di_*` 账号不会获发任何本地控制面 token。
- **成员停用、解绑与合并**：
  - 人员离职或需封禁时执行 `di admin user disable <userId>`：服务会立即中止其正在运行的会话与 Worker、撤销本地控制面 token，并**保留家目录**以便审计或归档；
  - 需要让用户重新执行 `/init` 开新账号时执行 `di admin user unbind <userId> [--instance feishu:<name>]`；
  - 需将两个账号的渠道身份归并到一个主体时执行 `di admin user merge <fromUserId> <toUserId>`（仅合并身份映射，不合并磁盘目录）。

### 5. 升级、备份、迁移与安全卸载

- **常规升级**：重新运行 `curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh` 即可下载校验新版本并平滑重启后台服务。如果版本更新了内置个人助理模板，再按需执行：
  ```bash
  di channel feishu update <name> --preset personal-assistant
  # 若提示存在旧版/定制差异且确认要备份后升级，追加 --refresh-preset：
  # di channel feishu update <name> --preset personal-assistant --refresh-preset
  di service reload
  ```
- **备份与迁移清单**：
  - 控制面状态：`{DATA_DIR}/config/`（`service.json`、`daemon.env`、`models.json`、`auth.json`、`templates/`）与 `{DATA_DIR}/users.json`；
  - 用户数据：`none` 模式位于 `{DATA_DIR}/homes/`；`os-user` 模式位于各用户的 `/home/di_*`（及 `bind-os` 绑定账号的家目录）；
  - 恢复迁移后请确认权限：`{DATA_DIR}/config` 为 `0700`，`daemon.env` / `auth.json` / `users.json` 为 `0600`，用户家目录为 `0700` 且属主 UID/GID 正确。
- **资产盘点与安全卸载**：
  - `di info`：列出当前二进制、CLI 记忆配置、数据目录、模板与缓存目录、后台服务及全部托管 Linux 账号；
  - `di uninstall --dry-run`：预览将清理的对象；默认卸载仅移除服务注册、二进制与缓存并保留数据目录，如需连同数据目录一并清除再加 `--purge-data`。

---

## 五、日常运维命令速查

### 服务托管与热重载

```bash
di service start           # 启动已安装的后台服务
di service status          # 查看运行状态（Linux 同步支持 systemctl status di）
di service logs -f         # 实时日志（Linux 同步支持 journalctl -u di -f）
di service reload          # 修改 service.json 或 daemon.env 后 SIGHUP 增量热重载（未变更机器人不断线）
di service restart         # 重启服务（切换 isolation.mode 后必需）
di service stop
di service uninstall       # 仅卸载后台服务注册，保留二进制与数据目录
di info                    # 盘点本机写入的全部文件、服务与托管账号
di uninstall --dry-run     # 预览卸载清单（默认保留数据目录，加 --purge-data 一并删除）
```

### 多机器人管理

```bash
di channel feishu list
di channel feishu test
di channel feishu update <name> --group-mode open --default-model <provider/model>
di channel feishu update <name> --preset personal-assistant                  # 启用预设并自动更新未改动官方文件
di channel feishu update <name> --preset personal-assistant --refresh-preset # 备份有差异的旧模板并升级到新版
di channel feishu update <name> --browser                                    # 仅为该机器人开启内置浏览器能力（--no-browser / --clear-browser）
di channel feishu disable <name>
di channel feishu enable <name>
di channel feishu remove <name> --purge-env
```

### 用户与运行态管理

```bash
di admin user list                                     # 查看所有用户、Linux 绑定与飞书实例
di admin grant <userId>                                # 授予飞书私聊 /admin 管理权限
di admin revoke <userId>                               # 撤销管理员权限
di admin user rename <userId> <newName>                # 修改渠道账号名（保留家目录与会话）
di admin user unbind <userId> [--instance feishu:abc]  # 解绑身份以便重新 /init（保留原家目录）
di admin user bind-os <userId> <linuxUser>             # 绑定到宿主机已有 Linux 用户（os-user 模式）
di admin user add-os <linuxUser> [--name <display>]    # 为宿主机已有 Linux 用户建号并授权使用 di ask
di admin user merge <fromUserId> <toUserId>            # 合并身份绑定（不合并目录文件）
di admin user disable <userId>                         # 禁用并立即终止活动 runtime/worker
di admin user enable <userId>
di admin runtime list                                  # 查看当前活动用户会话与队列
di admin runtime abort <userId>                        # 强制中止指定用户活动请求
di admin runtime invalidate <userId>                   # 销毁并回收指定用户运行态缓存
di admin browser status --probe                        # 探测内置浏览器环境（路径、版本、中文字体或远端 CDP）
di admin browser enable [--cdp-url <url>] [--probe]    # 全局启用内置浏览器能力（默认 local，传 --cdp-url 切 remote）
di admin browser disable                               # 全局关闭内置浏览器能力
```

---

## 六、常见问题排查

| 现象 | 排查方式 |
|---|---|
| `di doctor` 提示缺少飞书环境变量 | 执行 `di channel feishu auth <name>` 录入凭据，或检查 `{DATA_DIR}/config/daemon.env` |
| `di doctor` 报 `feishu-duplicate-app-id` | 多个已启用实例共用了同一个飞书 `App ID`；用 `di channel feishu remove <旧实例> --purge-env` 清理后 `di service reload` |
| 飞书发消息无回复 | 运行 `di service logs -n 50` 确认长连接已建立；群聊检查 `groupMode` 是否为 `disabled`（`mention` 模式需 `@机器人`） |
| 重复发 `/init` 提示已初始化 | 该飞书账号在当前实例下已绑定用户；需改名用 `di admin user rename`，需重新开号用 `di admin user unbind` |
| 升级后服务端模板仍为旧版 | 重跑 `di channel feishu update <name> --preset personal-assistant`；若提示存在旧版/定制差异，加 `--refresh-preset`（会先自动备份旧文件）再 `di service reload` |
| 非 root 用户执行 `di ask` 提示未授权 | `os-user` 模式下管理员需先执行 `di admin user add-os <linuxUser>` 或 `bind-os` 授权该 Linux 用户 |
| 浏览器中文网页截图显示方块乱码 | Linux 宿主机缺少中文字体；执行 `sudo apt install -y fonts-noto-cjk`（或 `dnf install -y google-noto-sans-cjk-fonts`），再用 `di doctor --probe` 验证 |
| `os-user` 模式无法启动 | 确认运行在 Linux、具备 root 权限与 `useradd` / `groupadd` / `setpriv`，详见 `di doctor` 输出 |
