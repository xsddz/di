# 独立部署指南（单文件二进制 + 模型配置 + 飞书连接）

本文说明如何将 DI 编译为单文件可执行程序，独立部署到目标 Linux 或 macOS 机器，完成基础模型与凭据配置、连接飞书，并通过 `systemd` 或 `launchd` 长期运行。

---

## 一、构建并分发单文件可执行程序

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

### 2. 写入守护进程环境文件

凭据不写入 `service.json`，而是通过环境变量或受保护的 `daemon.env` 文件注入：

```bash
cp /var/lib/di/config/daemon.env.example /var/lib/di/config/daemon.env
chmod 600 /var/lib/di/config/daemon.env
```

编辑 `/var/lib/di/config/daemon.env`，填入飞书凭据：

```ini
PI_SERVICE_DATA_DIR=/var/lib/di
FEISHU_DEFAULT_APP_ID=cli_xxxxxxxxxxxxxxxx
FEISHU_DEFAULT_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

---

## 五、部署自检与本地对话验证

1. 运行自检，确认数据目录、`service.json`、全局模型/凭据及飞书环境变量全部通过：

   ```bash
   di doctor --data-dir /var/lib/di --env-file /var/lib/di/config/daemon.env
   ```

2. 在启动飞书前，先用本地一次性 CLI 验证真实模型连通：

   ```bash
   di ask --data-dir /var/lib/di --env-file /var/lib/di/config/daemon.env --no-session "你好，请简短回复：连接成功"
   ```

3. 前台试启动飞书守护进程，确认日志输出 `WebSocket 长连接已建立`：

   ```bash
   di daemon --data-dir /var/lib/di --env-file /var/lib/di/config/daemon.env
   ```

按 `Ctrl+C` 可优雅退出。

---

## 六、配置后台守护进程

### Linux（systemd）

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
   EnvironmentFile=/var/lib/di/config/daemon.env
   ExecStart=/usr/local/bin/di daemon --data-dir /var/lib/di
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
