# Pi 一次性任务模式调研

> **历史文档，非当前产品规范。**
>
> 本文记录项目早期对 pi 一次性任务能力的调研。该调研后来成为 DI CLI 采用“进程内、单次执行、可选内存 session”设计的输入。当前 DI CLI 的真实参数和行为见[CLI 一次性任务指南](../guides/cli-one-shot.md)；pi 集成现状见[pi 集成映射](../integrations/pi.md)。

## 调研结论

Pi 支持在命令行中执行一次性任务，无需交互，并可通过内存 session 避免加载历史和保存会话文件：

```bash
pi --no-session -p "你的任务描述"
```

## 参数含义

| 参数 | 调研时确认的作用 |
|------|------------------|
| `--no-session` | 不创建会话文件，使用 ephemeral/in-memory session |
| `-p` / `--print` | 非交互执行，输出结果后退出 |

调研确认的关键区别：单独使用 `-p` 时仍会正常保存 session；只有同时使用 `--no-session` 才不会读取或创建 session 文件。

## 调研示例

```bash
# 代码审查
pi --no-session -p "Review the code in src/"

# 通过管道传入上下文
cat README.md | pi --no-session -p "Summarize this text"

# 指定模型和思考等级
pi --no-session -p "Help me refactor" \
  --model anthropic/claude-sonnet-4-5:high

# 限制工具
pi --no-session -p "Analyze the codebase" --tools read,grep,find,ls
```

## 当时一并调查的参数

| 参数 | pi 能力 |
|------|---------|
| `--model <pattern>` | 指定模型，支持 `provider/id` 和思考等级后缀 |
| `--tools <list>` | 工具白名单 |
| `--exclude-tools <list>` | 排除指定工具 |
| `--no-tools` | 禁用全部工具 |
| `--thinking <level>` | 指定思考等级 |
| `--append-system-prompt <text>` | 追加系统提示词 |
| `--system-prompt <text>` | 替换系统提示词 |

这些是对原生 pi 的调研结果，不代表 DI CLI 应当或已经逐项暴露。当前 DI 只提供产品实际消费且符合多用户安全边界的参数。

## 其他被调查的 pi 运行模式

| 模式 | pi 命令 | 调研结论 |
|------|---------|----------|
| Print | `pi -p "任务"` | 非交互退出，默认仍保存 session |
| JSON | `pi --mode json "任务"` | 输出事件流，适合程序解析 |
| RPC | `pi --mode rpc` | 提供进程间 JSON 协议，适合非 Node.js 集成 |
| Ephemeral | `pi --no-session -p "任务"` | 非交互且不保存 session |

## 对 DI 设计的影响

该调研支持了以下早期决策，后续已经在当前架构中落地：

1. CLI 采用 Unix 风格的一次调用，而不是 REPL；
2. CLI 直接 import Core，不依赖 daemon，也不为本地调用增加 RPC 子进程；
3. 默认允许持久 session，显式 `--no-session` 时使用 pi `SessionManager.inMemory()`；
4. JSON 输出、模型和思考等级作为 DI CLI 的显式能力提供；
5. DI 不照搬 pi TUI/CLI 的全部参数，而是通过 PlatformAdapter 和 Core 暴露服务真实支持的能力；
6. 多用户身份、配置、认证、文件边界和管理员能力由 DI 补充，但 Agent/session 行为优先复用 pi 公共 API。

后续实现已经超出本调研的范围，例如附件输入、TTY 认证续接、用户空间和 Conversation Scope。它们应以当前代码、功能矩阵、协议和操作指南为准。

## 当时的参考来源

- `pi --help`
- pi 随包文档：`usage.md`、`sessions.md`、`rpc.md`、`json.md`

本文以项目目标版本 pi 0.84.4 的调研背景保存；未来 pi 升级不回写本文，而应更新当前集成文档和操作指南。
