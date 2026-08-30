# di — 多用户 AI 助手服务

基于 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（0.84+）构建的多用户 AI 助手服务平台。设计文档见 [docs/00-overview.md](./docs/00-overview.md)。

## 结构

```
packages/core     核心服务层（身份映射、用户空间、配置、会话、命令、管理）
apps/daemon       守护进程（当前：飞书 WebSocket 长连接渠道）
apps/cli          命令行入口（一次性对话、管理命令）
```

## 快速开始

```bash
npm install
npm run typecheck

# CLI（本地用户，直接走核心层）
npm run dev:cli -- user                      # 查看本地用户与家目录
npm run dev:cli -- ask "你好"                 # 一次性对话
npm run dev:cli -- admin model list          # 管理命令

# daemon（飞书渠道）
export FEISHU_APP_ID=...
export FEISHU_APP_SECRET=...
export PI_SERVICE_DATA_DIR=./data            # 生产环境建议 /data
npm run dev:daemon
```

## 配置

- 全局模型池：`{DATA_DIR}/config/models.json`（管理员维护）
- 全局 API Key：`{DATA_DIR}/config/auth.json`（格式 `{"<providerId>": {"type": "api_key", "key": "sk-..."}}`）
- 用户目录：`{DATA_DIR}/homes/{userId}/`（`.pi/agent/` + `workspace/`）

用户私钥放 `{DATA_DIR}/homes/{userId}/.pi/agent/auth.json`，优先于全局。

## 状态

MVP（阶段 0）：飞书单聊纯文本对话已跑通链路。流式回复、文件收发、命令交互卡片见 [docs/00-overview.md](./docs/00-overview.md) 演进路线。
