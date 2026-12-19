# CLI 使用指南

`di` 是唯一可执行入口，既包含服务运维子命令，也内置进程内 `CliAdapter`（`di ask`）——无需启动 `di daemon`，执行一次任务后即退出。

## 一、`di ask` 一次性任务

```bash
di ask "解释这个仓库的目录结构"
printf '%s\n' "总结这段内容" | di ask
di ask --no-session --json --model anthropic/claude-sonnet-4-5 --file ./README.md "审查文档"
di ask '!git status'
di ask /help
```

### 常用参数

| 参数 | 说明 |
|---|---|
| `--no-session` | 使用内存 Session（`SessionManager.inMemory()`），本次任务不落盘 JSONL |
| `--json` | stdout 输出单行结构化 `OutgoingMessage` JSON，进度日志写入 stderr |
| `--model <provider/modelId>` | 仅覆盖本次任务的模型，不修改用户默认模型 |
| `--thinking <level>` | 仅覆盖本次任务的思考等级，不修改默认值 |
| `--file <path>` | 附加本地文件或图片（可重复指定，校验后写入用户 `workspace/inbox/`） |
| `--data-dir <path>` | 显式覆盖本机默认数据目录 |

### Session 语义

| 模式 | 自动延续上次历史 | 保存本次 JSONL | 适用场景 |
|---|---|---|---|
| 默认 | 否（每次新建独立 Session） | 产生记录时保存 | 独立任务，同时保留可供 `/resume` 显式恢复的记录 |
| `--no-session` | 否 | 否 | 脚本、CI、无痕一次性分析 |

- 认证交互在 TTY 终端中支持无回显 API Key、`select`、`text` 与 `manual code` 续接；非 TTY 环境不会伪造确认或交互输入。
- `di ask /model <provider/model>` 仅影响当前单次会话；持久化修改个人默认模型需加 `--default`。

## 二、全部顶层子命令

| 命令 | 用途 |
|---|---|
| `di setup` | 五步交互部署与重配向导 |
| `di init` | 初始化数据目录、`service.json` 与凭据模板 |
| `di doctor [--probe]` | 部署配置自检与飞书凭据连通实测 |
| `di daemon` | 前台启动远程渠道守护进程（支持 `SIGHUP` 热重载） |
| `di service <action>` | 系统后台服务托管（`install / status / logs / reload / restart / stop / uninstall`） |
| `di channel feishu <action>` | 多飞书机器人管理（`list / add / update / auth / enable / disable / remove / test`） |
| `di admin <group>` | 全局模型、供应商、凭据、用户（`list/rename/unbind/merge/bind-os/enable/disable`）、权限与 runtime 管理 |
| `di ask [prompt]` | 进程内一次性对话、斜杠命令或直接 Shell 执行 |
| `di user` | 查看当前本地 CLI 用户的 `userId`、目录路径与配置位置 |
| `di info [--json]` | 盘点本机安装的二进制、配置文件、后台服务与托管 Linux 账号 |
| `di uninstall` | 安全卸载服务、配置与二进制（支持 `--dry-run` / `--purge-data` / `-y`） |

## 三、与原生 `pi` CLI 的关系

`di ask --no-session "任务"` 对应原生 `pi 1.10.0` 的 `pi --no-session -p "任务"`，但 DI 仅暴露服务平台真实支持的参数，同时复用 DI 的身份映射、用户空间、全局+用户双层配置、文件安全边界与 `AdminService`。
