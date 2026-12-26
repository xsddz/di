# 部署与运维指南

本文说明如何在 Linux（`x64` / `arm64`）或 macOS（`arm64`）机器上部署 DI 单文件服务、配置大模型与飞书多机器人，以及日常运维。

---

## 一、一键安装与交互配置（推荐）

目标机器无需安装 Node.js、pnpm 或 Bun：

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

> 运行中的 `di daemon` 会自动检测 `models.json` 与 `auth.json` 变更，在用户下一次请求时无损热刷新，无需重启服务。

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

## 四、日常运维速查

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
di channel feishu update <name> --preset personal-assistant   # 为已有机器人补齐内置人格与长期记忆模板（不覆盖用户已有文件）
di channel feishu disable <name>
di channel feishu enable <name>
di channel feishu remove <name> --purge-env
```

### 用户与权限管理

飞书用户首次私聊机器人发送 `/init <账号名>` 完成初始化。管理员可执行：

```bash
di admin user list                                     # 查看所有用户、Linux 绑定与飞书实例
di admin grant <userId>                                # 授予管理员权限（可在飞书发 /admin）
di admin revoke <userId>                               # 撤销管理员权限
di admin user rename <userId> <newName>                # 修改渠道账号名（保留家目录与会话）
di admin user unbind <userId> [--instance feishu:abc]  # 解绑身份以便重新 /init（保留原家目录）
di admin user bind-os <userId> <linuxUser>             # 绑定到宿主机已有 Linux 用户（os-user 模式）
di admin user add-os <linuxUser> [--name <display>]    # 为宿主机已有 Linux 用户直接建 DI 账号并授权使用 di ask
di admin user merge <fromUserId> <toUserId>            # 合并身份绑定（不合并目录文件）
di admin user disable <userId>                         # 禁用并立即终止活动 runtime/worker
di admin user enable <userId>
```

---

## 五、常见问题排查

| 现象 | 排查方式 |
|---|---|
| `di doctor` 提示缺少飞书环境变量 | 执行 `di channel feishu auth <name>` 录入凭据，或检查 `{DATA_DIR}/config/daemon.env` |
| `di doctor` 报 `feishu-duplicate-app-id` | 多个已启用实例共用了同一个飞书 `App ID`；用 `di channel feishu remove <旧实例> --purge-env` 清理后 `di service reload` |
| 飞书发消息无回复 | 运行 `di service logs -n 50` 确认长连接已建立；群聊检查 `groupMode` 是否为 `disabled`（`mention` 模式需 `@机器人`） |
| 重复发 `/init` 提示已初始化 | 该飞书账号在当前实例下已绑定用户；需改名用 `di admin user rename`，需重新开号用 `di admin user unbind` |
| `os-user` 模式无法启动 | 确认运行在 Linux、具备 root 权限与 `useradd` / `groupadd` / `setpriv`，详见 `di doctor` 输出 |
