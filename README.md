# di — 多用户 AI 助手服务

基于 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（0.84+）构建的多用户 AI 助手服务平台。平台总览见 [docs/overview.md](./docs/overview.md)，当前支持范围见 [docs/feature-status.md](./docs/feature-status.md)，私聊/群聊/话题隔离见 [Conversation Scope](./docs/concepts/conversation-scope.md)，CLI 一次性任务见[操作指南](./docs/guides/cli-one-shot.md)，Agent Backend 已由默认 pi 实现、非 pi 参考验证实现及有界 Session 迁移共同验证；参考实现不作为产品 Backend 开放，协议目录见 [docs/protocols/](./docs/protocols/README.md)，新渠道接入遵循 [PlatformAdapter v1](./docs/protocols/channel-adapter.md)。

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
pnpm dev:cli ask "你好"                 # 一次性对话，默认保存 session
printf '总结这段内容' | pnpm dev:cli ask  # stdin 管道输入
pnpm dev:cli ask --no-session "一次性任务" # 内存 session，不读取或保存历史
pnpm dev:cli ask --json /help          # 单行 JSON 输出
pnpm dev:cli ask --model openai/gpt-5 --thinking high "分析问题"
pnpm dev:cli ask --file ./report.pdf "总结附件"
pnpm dev:cli admin model list          # 管理命令

# daemon（显式启用飞书渠道；环境变量仅对本次命令生效）
FEISHU_ENABLED="true" \
FEISHU_APP_ID="你的App ID" \
FEISHU_APP_SECRET="你的App Secret" \
PI_SERVICE_DATA_DIR="./data" \
pnpm dev:daemon

# 使用默认数据目录 ./data 时可省略 PI_SERVICE_DATA_DIR
FEISHU_ENABLED="true" FEISHU_APP_ID="你的App ID" FEISHU_APP_SECRET="你的App Secret" pnpm dev:daemon
```

## 渠道配置

CLI 是默认可用的进程内渠道，`di ask` 直接 import core 并遵循 `PlatformAdapter`，不需要启动 daemon。当前定位为 Unix 风格单次命令：执行一条对话或 slash command、输出最终结果并退出；同一次供应商认证所需的 TTY secret/select/text/manual code 可在进程内续接，但这不是 REPL。交互式连续对话后续作为独立模式实现。远程渠道由 daemon 显式启用。长期非秘密设置位于 `{DATA_DIR}/config/service.json`（样例见 [`docs/service-config.example.json`](./docs/service-config.example.json)），优先级为代码默认值 → 配置文件 → 环境变量 → 当前 daemon CLI flags。飞书凭据只从 Secret Store/环境变量读取，不写入该文件；凭据存在不会隐式启用渠道。禁用时不会初始化 SDK 或建立连接，启用但缺少凭据时启动失败。

```json
{
  "agent": {
    "maxPendingOperationsPerUser": 8
  },
  "channels": {
    "feishu": {
      "enabled": true,
      "groupMode": "disabled",
      "replyInThread": true
    }
  }
}
```

Agent 队列上限可用 `PI_MAX_PENDING_OPERATIONS_PER_USER` 或 `--max-pending-operations-per-user` 覆盖，范围 1–100，默认 8；超过后返回 `operation.busy`，`/abort` 不受该限制。

飞书对应覆盖项：`FEISHU_ENABLED`、`FEISHU_GROUP_MODE=disabled|mention|open`、`FEISHU_REPLY_IN_THREAD`，以及 `--feishu-enabled`、`--feishu-disabled`、`--feishu-group-mode`、`--feishu-reply-in-thread`。可用 `PI_SERVICE_CONFIG` 或 `--config` 指定文件。`disabled` 只处理单聊，`mention` 只处理群内明确 @ 机器人的消息，`open` 处理全部群消息。direct、group 和 thread 分别使用独立 session scope，避免单聊上下文进入群聊或其他话题。

飞书开发者后台需要完成：

1. 开启机器人能力；
2. 订阅事件 `im.message.receive_v1`，使用 WebSocket 长连接；
3. 开通消息权限（发送、回复、更新消息卡片）以及 `im:resource`（下载消息图片和文件）；
4. 在「应用 → 事件与回调 → 回调配置」中启用 `card.action.trigger`。

第 4 项用于处理 `/model` 等卡片交互、确认操作和认证输入表单。未启用时普通消息事件仍可到达，但选择、确认和认证续接不会触发服务端回调。

飞书回复默认使用极简 Card 2.0：

- 通过 `replyTo` 回复原问题；
- 普通模型对话收到后立即回复轻量占位卡片，随后以最多每秒一次的频率增量更新 assistant 正文；超长最终回复按段落分为多张卡，正文不截断；纯命令直接回复结果；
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
/provider                          查看所有供应商及认证状态
/provider auth <provider>          使用 pi 完成 OAuth 或 API Key 认证
/provider logout <provider>        删除该供应商的用户凭据
/provider add <名称> <Base URL> [模型ID,模型ID]
/provider edit <名称> <Base URL> [模型ID,模型ID]
/provider edit <名称> <Base URL> [模型ID,模型ID]
/provider remove <id>              删除自定义供应商，需显式确认
/provider reset <id>               重置内置供应商覆盖，需显式确认
/admin model list                  查看全局模型
/admin user list|merge|enable|disable ...
/admin admin grant|revoke <userId>
/admin runtime list|abort|invalidate ...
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

Agent 的 `read`、`edit`、`write` 保留 pi 原生命令名称和参数，但实际文件 operations 被限制在当前用户 `workspace/`，无法读取同一 home 下的 `.pi/agent/auth.json` 等配置与秘密，也会拒绝 `..`、绝对路径和符号链接逃逸。pi 原生 Shell 工具不再因缺少沙箱而移除，并以当前用户 workspace 为 cwd；它仍继承共享 daemon 的宿主权限，当前只适用于受信用户与受信任务。

`/provider` 是供应商、对应模型和认证的统一入口：内置供应商可直接认证，也可创建用户级 Base URL 覆盖并保留 pi 内置模型目录；新增兼容供应商时填写名称、Base URL 和可选模型 ID，确认保存后在支持的渠道继续认证。底层仍分别复用 pi `models.json` 与 `ModelRuntime.login/logout()`。API Key 不通过普通聊天收集，飞书单聊使用 Card 2.0 密码表单；OAuth 流程需要的选择、普通文本和 manual code 也使用请求级认证表单。所有输入直接返回当前 pi 登录调用，不转换成聊天消息或 slash command。用户凭据写入 `{DATA_DIR}/homes/{userId}/.pi/agent/auth.json`，读取时用户优先、全局兜底；`/provider logout` 只删除用户凭据。`/model` 只负责选择模型，默认仅影响当前会话，追加 `--default` 时保存 pi 默认模型。

## 状态

当前已完成飞书单聊、可配置群聊与话题隔离、文本/图片/文件接收分析、用户确认后的工作区文件发送、节流式正文增量更新、超长回复分卡、状态卡片、消息队列、重复事件过滤、会话控制命令和模型切换。CLI 支持显式 `--file` 入站附件。后续能力见 [docs/overview.md](./docs/overview.md) 演进路线。
