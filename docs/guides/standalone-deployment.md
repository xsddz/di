# 独立部署指南（一键安装 + 交互向导 + 服务托管）

本文说明如何在目标 Linux（`x64` / `arm64`）或 macOS（`arm64`）机器上快速安装 DI 单文件可执行程序，完成大模型与飞书连接配置，并交由 `systemd` 或 `launchd` 长期运行。

---

## 快速通道：一键安装 + 一体化向导（推荐）

目标机器**不需要** Node.js、pnpm、Bun 或源码仓库，执行一条命令即可完成下载、SHA256 校验、交互配置与后台服务托管：

```bash
curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh
```

脚本会自动完成：

1. 探测当前系统与 CPU 架构（`linux-x64` / `linux-arm64` / `darwin-arm64`），下载 GitHub Release 单文件并校验 `SHA256SUMS.txt`；
2. 安装至 `/usr/local/bin/di`（无 sudo/root 权限时自动回落 `~/.local/bin/di`）；
3. 首次安装自动启动 `di setup` 一体化交互向导：
   - 选择运行隔离模式（Linux 上默认推荐 **`os-user` 系统用户隔离**：每个 DI 用户自动分配独立 Linux 账号与 `0700` 家目录、降权独立 Worker 进程与全局 API Key 零暴露代理；也可选单目录轻量模式 `none`）；
   - 初始化数据目录并记住为本机默认目录（后续所有 `di` 命令可省略 `--data-dir`）；
   - 选择内置主流供应商或自定义中转/本机 Ollama（自动尝试发现模型列表）并设默认模型；
   - 录入飞书机器人 `App ID` / `App Secret`（无回显）并**当场联网校验**；
   - 执行 `di doctor --probe` 与真实大模型连通试跑；
   - 一键安装并启动后台开机自启服务（Linux 默认系统级 `/etc/systemd/system/di.service`，直接支持 `systemctl status di` 与 `di service status`；`os-user` 模式下控制面自动以 `root` 调度降权 Worker；macOS 自动安装 `launchd`）。

常用运维命令（全部免输 `--data-dir`）：

```bash
di service status                      # 查看运行状态（Linux 也支持 systemctl status di）
di service logs -f                     # 实时查看日志（Linux 也支持 journalctl -u di -f）
di service reload                      # 新增/修改飞书机器人后 SIGHUP 增量热重载（在线对话不断线）
di service restart                     # 重启守护进程
di service stop                        # 停止守护进程
di service uninstall                   # 卸载后台服务（保留数据目录）
di channel feishu add                  # 交互式新增更多角色机器人
di admin user bind-os <userId> <user>  # 将 DI 用户绑定到宿主机已有 Linux 账号（os-user 模式）
di setup                               # 随时重跑向导修改配置（不破坏已有用户数据）
```

> **一键升级**：未来有新版本发布时，在目标机器重新执行同一条 `curl ... | sh` 即可自动覆盖二进制并平滑重启已安装的后台服务。
>
> **离线/内网安装**：先在同架构构建机执行 `pnpm build:binary`，将 `dist/di` 拷贝到目标机后执行 `sh install.sh --from ./di` 或直接运行 `./di setup`。

---

以下章节说明分步/非交互自动化部署细节（适用于脚本编排或排查）。

## 一、手动构建并分发单文件可执行程序

在具备源码与构建环境的机器（需与目标机器相同操作系统与 CPU 架构）上构建：

```bash
pnpm install --frozen-lockfile
pnpm build:binary
```

构建产物位于 `dist/di`。将其拷贝到目标机器（例如 `/usr/local/bin/di`）并赋予执行权限：

```bash
sudo install -m 0755 dist/di /usr/local/bin/di
di --version
```

目标机器运行 `di` 不需要源码仓库、`node_modules` 或 Node.js/Bun 环境。

---

## 二、初始化部署数据目录

选择独立数据目录（以 `/var/lib/di` 为例；个人机器也可用 `$HOME/.local/share/di`）：

```bash
di init --data-dir /var/lib/di
```

该命令会创建：

- `/var/lib/di/config/service.json` — 非秘密服务与飞书实例配置（默认预置并启用 `default` 实例）
- `/var/lib/di/config/daemon.env.example` — 守护进程环境变量模板
- `/var/lib/di/homes/` — 多用户隔离家目录根路径

常用初始化参数：

- `--feishu-instance <name>`：自定义飞书实例名称（默认 `default`）
- `--group-mode <disabled|mention|open>`：群聊响应策略（默认 `disabled`，仅私聊）
- `--domain <feishu|lark>`：服务区域（中国大陆飞书用 `feishu`，国际版 Lark 用 `lark`）
- `--no-feishu`：仅用于本地 CLI，不预置飞书实例

---

## 三、基础模型配置

DI 采用**全局模型池 + 用户覆盖**机制：管理员配置好的全局模型与全局凭据会立刻对所有飞书用户和本地 CLI 生效；用户在运行中也可通过 `/provider` 补充个人供应商。

后续所有命令均可通过 `--data-dir /var/lib/di` 或环境变量 `PI_SERVICE_DATA_DIR=/var/lib/di` 指定数据目录。为简洁起见，下面先导出变量：

```bash
export PI_SERVICE_DATA_DIR=/var/lib/di
```

### 方式 A：使用内置供应商（Anthropic / OpenAI / Google 等）

1. 查看可用的内置供应商 ID：

   ```bash
   di admin provider list --all
   ```

2. 安全配置全局 API Key（写入 `0600` 权限的 `/var/lib/di/config/auth.json`，输入不回显）：

   ```bash
   di admin auth set anthropic
   # 自动化/非交互环境可使用 --stdin 或 --from-env：
   # printf '%s' "$ANTHROPIC_API_KEY" | di admin auth set anthropic --stdin
   # di admin auth set openai --from-env OPENAI_API_KEY
   ```

3. （可选）如果通过代理/网关访问内置供应商，仅覆盖其 Base URL 并保留内置模型目录：

   ```bash
   di admin provider override anthropic https://proxy.example.com
   ```

4. 设置全局默认模型：

   ```bash
   di admin model default anthropic/claude-sonnet-4-5
   ```

### 方式 B：使用自定义中转或本地兼容 API（OpenAI / Anthropic / Gemini / Ollama / vLLM）

1. 添加全局自定义供应商：

   ```bash
   # 手动指定模型列表（支持 --reasoning / --vision / --context-window / --max-tokens）
   di admin provider add my-proxy https://api.example.com/v1 \
     --protocol openai-completions \
     --models gpt-4o,claude-sonnet-4-5 \
     --reasoning --vision

   # 或从 /models 自动发现（访问本机/内网 Ollama/vLLM 时显式加 --allow-private）
   di admin provider add ollama http://127.0.0.1:11434/v1 \
     --protocol openai-completions \
     --discover --allow-private
   ```

   支持的 `--protocol` 值：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`。

2. 保存该供应商的全局 API Key（若本地 Ollama 等无鉴权要求，可填写任意占位符如 `ollama`）：

   ```bash
   di admin auth set my-proxy
   ```

3. 设置全局默认模型：

   ```bash
   di admin model default my-proxy/gpt-4o
   ```

### 查看与热更新

```bash
di admin model list
di admin provider add-model my-proxy gpt-5.4 --reasoning --vision
di admin provider remove-model my-proxy gpt-4o
di admin auth list
```

> 运行中的 `di daemon` 会自动检测 `/var/lib/di/config/models.json` 与 `auth.json` 的变更，并在用户下一次请求时无损刷新缓存（保留当前会话历史），无需重启守护进程。

---

## 四、配置飞书应用与凭据

### 1. 飞书开放平台配置

在飞书开放平台（或 Lark Developer Console）创建企业自建应用：

1. 添加应用能力：**机器人**；
2. 权限管理：开通消息收发、读取群/私聊消息、文件/图片上传下载等所需 IM 权限；
3. 事件与回调：
   - 订阅方式选择 **使用长连接接收事件（WebSocket）**（无需公网回调 URL，内网机器出网即可）；
   - 订阅事件：`im.message.receive_v1`；
   - 回调配置启用卡片回传交互：`card.action.trigger`；
4. 发布应用版本，记录 `App ID` 与 `App Secret`。

### 2. 录入飞书凭据并实测连通性

凭据不写入 `service.json`，而是安全写入 `0600` 权限的 `/var/lib/di/config/daemon.env`（`di daemon`、`di doctor`、`di ask` 在未传 `--env-file` 时会自动加载该文件；进程显式环境变量优先级最高）：

```bash
# 交互终端无回显录入 App ID 与 App Secret，并立即向飞书开放平台校验有效性
di --data-dir /var/lib/di channel feishu auth default --verify

# 非交互脚本环境可通过 --app-id + --secret-stdin / --secret-from-env 录入：
# printf '%s' "$FEISHU_SECRET" | di --data-dir /var/lib/di channel feishu auth default \
#   --app-id cli_xxxxxxxxxxxxxxxx --secret-stdin --verify
```

### 3. 配置多个飞书机器人与角色差异化（可选）

单个 `di daemon` 可同时运行多个飞书机器人，每个机器人支持独立群聊策略、服务区域（`feishu` / `lark`）以及专属角色设定（备注、默认模型、附加角色提示词、默认工具集和初始资源模板目录）：

```bash
# 方式一：交互式向导（按步骤问答录入策略与凭据）
di --data-dir /var/lib/di channel feishu add

# 方式二：命令行直接添加一个只读代码评审机器人
di --data-dir /var/lib/di channel feishu add reviewer \
  --description "研发代码评审助手" \
  --group-mode mention \
  --default-model anthropic/claude-sonnet-4-5 \
  --system-prompt "你是严谨的代码审查专家，优先关注安全边界、并发风险和边界条件。" \
  --default-tools read,grep,find,ls \
  --verify

# 常用多机器人运维命令
di --data-dir /var/lib/di channel feishu list              # 查看全部实例与凭据状态
di --data-dir /var/lib/di channel feishu test              # 实测所有已启用实例凭据
di --data-dir /var/lib/di channel feishu update reviewer --group-mode open
di --data-dir /var/lib/di channel feishu disable reviewer  # 暂不停删数据
di --data-dir /var/lib/di channel feishu enable reviewer
di --data-dir /var/lib/di channel feishu remove reviewer --purge-env
```

- 每个机器人的用户在首次私聊发送 `/init <账号名称>` 时会自动套用该实例的 `defaultModel`、`systemPrompt`（受管 `APPEND_SYSTEM.md`）、`defaultTools` 与 `templateDir`（仅复制目标尚不存在的文件，不覆盖用户自定义）。
- 如果 `di daemon` 已经在运行，增删或修改机器人后只需向守护进程发送 `SIGHUP`（例如 `sudo systemctl reload di` 或 `kill -HUP <pid>`），DI 会增量对账：新增实例立刻上线、停用实例优雅断开、**未变更的机器人与在线对话完全不断线**。

---

## 五、部署自检与本地对话验证

1. 运行自检（加 `--probe` 可同时联网实测所有已启用飞书实例凭据）：

   ```bash
   di doctor --data-dir /var/lib/di --probe
   ```

2. 在启动飞书前，先用本地一次性 CLI 验证真实模型连通：

   ```bash
   di ask --data-dir /var/lib/di --no-session "你好，请简短回复：连接成功"
   ```

3. 前台试启动飞书守护进程（自动加载 `/var/lib/di/config/daemon.env`），确认日志输出 `WebSocket 长连接已建立`：

   ```bash
   di daemon --data-dir /var/lib/di
   ```

按 `Ctrl+C` 可优雅退出。

---

## 六、配置后台守护进程

### 一键托管（推荐）

```bash
# Linux 默认安装为系统级 /etc/systemd/system/di.service（可直接用 systemctl status di）
# macOS 自动安装为 ~/Library/LaunchAgents/local.di.daemon.plist
di service install --data-dir /var/lib/di

# 仅查看将生成的服务文件内容，不写入系统：
di service install --data-dir /var/lib/di --print

# Linux 无 sudo 权限时改用当前用户级 systemd：
di service install --data-dir "$HOME/.local/share/di" --user

# 常用托管命令：
di service status
di service logs -f
di service reload     # SIGHUP 增量热重载飞书机器人配置
di service restart
di service stop
di service uninstall  # 卸载服务注册，不删除数据目录
```

### 手工参考模板 — Linux（systemd）

1. 创建专用运行用户并授权数据目录：

   ```bash
   sudo useradd --system --create-home --shell /usr/sbin/nologin di
   sudo chown -R di:di /var/lib/di
   sudo chmod 600 /var/lib/di/config/daemon.env /var/lib/di/config/auth.json
   ```

2. 创建 `/etc/systemd/system/di.service`：

   ```ini
   [Unit]
   Description=DI Multi-User AI Assistant Daemon
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   User=di
   Group=di
   WorkingDirectory=/var/lib/di
   EnvironmentFile=-/var/lib/di/config/daemon.env
   ExecStart=/usr/local/bin/di daemon --data-dir /var/lib/di
   ExecReload=/bin/kill -HUP $MAINPID
   Restart=on-failure
   RestartSec=5
   NoNewPrivileges=true

   [Install]
   WantedBy=multi-user.target
   ```

3. 启动并设为开机自启：

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now di
   sudo systemctl status di
   # 新增或修改飞书机器人后平滑增量重载（不影响其他在线机器人）
   sudo systemctl reload di
   journalctl -u di -f
   ```

### macOS（launchd）

创建 `~/Library/LaunchAgents/local.di.daemon.plist`（按实际路径替换 `/Users/<you>`）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.di.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/di</string>
    <string>daemon</string>
    <string>--data-dir</string>
    <string>/Users/YOU/.local/share/di</string>
    <string>--env-file</string>
    <string>/Users/YOU/.local/share/di/config/daemon.env</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/YOU/.local/share/di</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/YOU/.local/share/di/daemon.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/YOU/.local/share/di/daemon.stderr.log</string>
</dict>
</plist>
```

加载并启动：

```bash
launchctl load -w ~/Library/LaunchAgents/local.di.daemon.plist
```

---

## 七、在飞书中初始化并开始对话

1. 在飞书中私聊已配置的机器人，发送初始化命令创建独立用户空间：

   ```text
   /init alice
   ```

2. 初始化完成后即可直接发送普通文本、图片、文件或富文本消息开始对话。
3. 常用用户命令：
   - `/help` — 查看可用命令
   - `/model` — 切换当前会话模型（加 `--default` 设为个人默认）
   - `/thinking` — 调整思考等级
   - `/new` / `/resume` / `/compact` / `/abort` — 会话与并发控制
   - `/provider` — 个人供应商与个人 API Key / OAuth 管理
4. 授予飞书用户管理员权限（之后可在飞书中执行 `/admin ...`）：

   ```bash
   di --data-dir /var/lib/di admin user list
   di --data-dir /var/lib/di admin grant u_xxxxxx
   ```

---

## 八、常见问题排查

| 现象 | 排查方式 |
|------|----------|
| `di doctor` 提示缺少飞书环境变量 | 确认已传 `--env-file` 或在当前 shell / `systemd EnvironmentFile` 中导出了 `service.json` 指定的 `appIdEnv` 与 `appSecretEnv` |
| `di doctor` 提示 0 个可用模型 | 执行 `di admin auth set <provider>` 配置全局 API Key，或检查 `di admin model list` |
| 飞书发消息无响应 | 查看 daemon 日志确认 `WebSocket 长连接已建立`；群聊场景确认 `service.json` 中 `groupMode` 不是 `disabled`（`mention` 模式需 `@机器人`） |
| 修改了全局模型但旧模型已下线 | DI 会自动检测全局配置更新并回退到新的全局默认或首个可用模型；也可用 `di admin model default <provider/model>` 明确指定默认模型 |
| 配置文件手改后报错 | `models.json` / `auth.json` / `service.json` 出现 JSON 语法错误时会明确指出文件路径与行/错误原因，修复后再次运行 `di doctor` 验证 |
