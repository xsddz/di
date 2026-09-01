# di — 多用户 AI 助手服务

基于 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（0.84+）构建的多用户 AI 助手服务平台。平台总览见 [docs/overview.md](./docs/overview.md)，当前支持范围见 [docs/feature-status.md](./docs/feature-status.md)，协议目录见 [docs/protocols/](./docs/protocols/README.md)，新渠道接入遵循 [PlatformAdapter v1](./docs/protocols/channel-adapter.md)。

## 结构

```
packages/core     核心服务层（身份映射、用户空间、配置、会话、命令、管理）
apps/daemon       守护进程（当前：飞书 WebSocket 长连接渠道）
apps/cli          命令行入口（一次性对话、管理命令）
```

## 运行环境

项目通过以下文件固定开发环境：

- `package.json#packageManager`：pnpm `10.28.2`
- `.node-version` / `.nvmrc`：Node.js `24.13.0`
- `.npmrc`：严格检查 Node.js 与 pnpm 版本

Corepack 会根据 `packageManager` 字段使用项目指定的 pnpm 版本：

```bash
corepack enable
pnpm --version       # 应为 10.28.2
node --version       # 应为 v24.13.0
```

> pnpm 负责固定包管理器版本，但不负责安装 Node.js。Node.js 可通过 nvm、fnm、mise、asdf 或 Volta 根据 `.nvmrc` / `.node-version` 切换。

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm typecheck

# CLI（本地用户，直接走核心层）
pnpm dev:cli user                      # 查看本地用户与家目录
pnpm dev:cli ask "你好"                 # 一次性对话
pnpm dev:cli admin model list          # 管理命令

# daemon（飞书渠道；环境变量仅对本次命令生效）
FEISHU_APP_ID="你的App ID" \
FEISHU_APP_SECRET="你的App Secret" \
PI_SERVICE_DATA_DIR="./data" \
pnpm dev:daemon

# 使用默认数据目录 ./data 时可省略 PI_SERVICE_DATA_DIR
FEISHU_APP_ID="你的App ID" FEISHU_APP_SECRET="你的App Secret" pnpm dev:daemon
```

## 飞书渠道配置

飞书开发者后台需要完成：

1. 开启机器人能力；
2. 订阅事件 `im.message.receive_v1`，使用 WebSocket 长连接；
3. 开通消息权限（发送、回复、更新消息卡片）以及 `im:resource`（下载消息图片和文件）；
4. 在「应用 → 事件与回调 → 回调配置」中启用 `card.action.trigger`。

第 4 项用于处理 `/model` 卡片下拉选择。未启用时普通对话、回复卡片仍可使用，但模型选择操作不会触发服务端回调。

飞书回复默认使用极简 Card 2.0：

- 通过 `replyTo` 回复原问题；
- 普通模型对话收到后立即回复轻量占位卡片，随后以最多每秒一次的频率增量更新 assistant 正文，正常完成或异常时写入最终卡片；纯命令直接回复结果；
- 模型对话的正文与运行信息之间使用分割线；
- 模型对话下方用一行小号灰色备注展示当前模型、上下文 token 使用量和耗时；
- 纯命令和本地逻辑不展示运行备注或分割线；
- `/help` 直接展示全部支持的命令；`/model`、`/resume`、`/fork`、`/tree` 和 `/thinking` 在飞书使用原生选择器。用户可直接要求助手发送指定工作区文件，确认后由当前渠道发送。

## 命令

```text
/help                              查看命令帮助
/new                               开始新会话
/session                           查看会话、模型和用户空间
/abort                             中止当前生成并取消等待请求
/compact [压缩重点]                压缩当前会话上下文
/resume [序号|sessionId]           查看或恢复历史会话
/thinking [等级] [--default]        查看或切换思考等级；可保存全局默认值
/model                             查看模型并打开选择器
/model <序号> [--default]          按列表序号切换；可保存默认模型
/model <provider>/<modelId> [--default]
/settings                         修改聊天服务安全白名单内的 pi 设置
/scoped-models                    管理 pi enabledModels 模型作用域
/login [provider]                  使用 pi 认证；OAuth 可在支持的渠道继续
/logout [provider]                 删除 /login 保存的用户凭据
/provider                          查看用户自定义供应商
/provider add <名称> <Base URL> [模型ID,模型ID]
/provider edit <名称> <Base URL> [模型ID,模型ID]
/provider remove <id>              删除前显示显式确认命令
/admin ...                         管理命令（仅管理员）
```

## 配置

- 全局模型池：`{DATA_DIR}/config/models.json`（管理员维护）
- 全局 API Key：`{DATA_DIR}/config/auth.json`（格式 `{"<providerId>": {"type": "api_key", "key": "sk-..."}}`）
- 用户目录：`{DATA_DIR}/homes/{userId}/`（`.pi/agent/` + `workspace/`）

全局 `models.json` 可指定初始默认模型：

```json
{
  "defaultModel": "my-provider/model-id",
  "providers": {}
}
```

用户私钥放 `{DATA_DIR}/homes/{userId}/.pi/agent/auth.json`，优先于全局。pi 已内置的供应商直接使用 `/login` 与 `/model`，不重复添加。`/login` 直接调用 pi `ModelRuntime.login()`：支持的 OAuth/device flow 可由飞书进度卡片继续；API Key 不通过普通聊天收集，飞书单聊使用 Card 2.0 密码表单的独立 Secret Input 控制面，其他渠道需提供等价能力、安全页面或可信 CLI。`/provider` 只补充 pi 没有的自定义兼容端点管理：用户填写名称、Base URL 和可选模型 ID，底层 `api` 协议由系统识别；无法可靠判断时才提供简短选择。添加/编辑会尝试公网 HTTPS 模型发现，失败时保留用户填写的模型 ID（未填写则允许空列表），并在确认后原子写入。API Key 不应通过普通聊天消息提交。`/model` 默认只切换当前会话，追加 `--default` 时调用 pi 的持久化模型切换；`/thinking ... --default` 保存 pi 全局默认思考等级。`/logout` 只删除 `/login` 存储的用户凭据，不影响环境变量或 `models.json`。

## 状态

当前已完成飞书单聊文本、图片和文件接收分析、用户确认后的工作区文件发送、原消息回复、节流式正文增量更新、状态卡片、消息队列、重复事件过滤、会话控制命令和模型切换。群聊和更完整的管理能力见 [docs/overview.md](./docs/overview.md) 演进路线。
