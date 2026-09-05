# Pi 一次性任务模式

Pi 支持在命令行中执行一次性任务，无需交互、不加载历史会话、不保存会话文件。

## 基本用法

```bash
pi --no-session -p "你的任务描述"
```

## 参数说明

| 参数 | 作用 |
|------|------|
| `--no-session` | 不创建会话文件，完全在内存中运行（ephemeral 模式） |
| `-p` / `--print` | 非交互模式，输出结果后直接退出 |

## 行为确认

- 不会加载历史会话
- 不会创建或保存会话文件
- 执行完毕直接退出
- 适合脚本调用或快速一次性任务

**注意**：单独使用 `-p` 时（不加 `--no-session`）**会正常保存会话文件**。如果希望一次性执行且不留痕，必须显式加上 `--no-session`。

## 示例

```bash
# 代码审查
pi --no-session -p "Review the code in src/"

# 读取文件并分析（通过管道传入上下文）
cat README.md | pi --no-session -p "Summarize this text"

# 指定模型（支持 provider/id 和 :thinking 后缀）
pi --no-session -p "Help me refactor" --model anthropic/claude-sonnet-4-5:high

# 只读模式（限制工具权限）
pi --no-session -p "Analyze the codebase" --tools read,grep,find,ls
```

## 常用搭配参数

| 参数 | 作用 |
|------|------|
| `--model <pattern>` | 指定模型，支持 `provider/id` 与 `:thinking` 级别后缀 |
| `--tools <list>` | 工具白名单（逗号分隔） |
| `--exclude-tools <list>` | 工具黑名单（逗号分隔） |
| `--no-tools` | 禁用所有工具 |
| `--thinking <level>` | 思考级别：off / minimal / low / medium / high / xhigh / max |
| `--append-system-prompt <text>` | 在默认系统提示词后追加内容（可多次使用） |
| `--system-prompt <text>` | 完全替换系统提示词 |

## 其他一次性模式

| 模式 | 命令 | 说明 |
|------|------|------|
| Print 模式 | `pi -p "任务"` | 非交互，输出后退出（默认保存会话文件） |
| JSON 模式 | `pi --mode json "任务"` | 输出 JSON 格式事件流，适合程序解析 |
| RPC 模式 | `pi --mode rpc` | 进程间 JSON 协议通信，用于非 Node.js 集成 |
| Ephemeral 模式 | `pi --no-session -p "任务"` | 非交互 + 不保存会话，最干净的一次性执行 |

## 与本服务的关系

本服务的 CLI 入口提供同等核心语义：`di ask` 直接复用 core、执行一次请求后退出，**不经过 daemon 进程**。默认使用持久 session；显式 `--no-session` 时使用 pi `SessionManager.inMemory()`，不读取或创建 session JSONL。CLI 还支持 stdin、`--json`、`--model` 与 `--thinking`。管理命令同样直接调用 AdminService。详见[总体设计](../overview.md)。

## 参考

- CLI 帮助：`pi --help`
- pi 官方文档（随包发布）：`pi-coding-agent/docs/`（usage.md、sessions.md、rpc.md、json.md）
