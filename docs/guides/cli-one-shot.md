# CLI 一次性任务

DI CLI 是进程内 `CliAdapter`：直接调用 Core，执行一次请求后退出，不依赖 daemon，也不是 REPL。本方案最初参考了对 pi 原生一次性、Print、JSON 和 RPC 模式的[早期调研](../design/04-pi-one-shot-research.md)；本文只说明当前 DI CLI 的有效行为。

## 基本用法

```bash
pnpm dev:cli ask "你的任务描述"
```

也可以从 stdin 读取：

```bash
printf '%s\n' "总结当前项目" | pnpm dev:cli ask
```

默认使用用户的持久 session。需要完全在内存中执行、不读取或创建 session JSONL 时，显式使用：

```bash
pnpm dev:cli ask --no-session "一次性任务"
```

## 常用参数

| 参数 | 作用 |
|------|------|
| `--no-session` | 使用 pi `SessionManager.inMemory()`；不读取或保存历史 session |
| `--json` | stdout 输出结构化 JSON，适合脚本处理 |
| `--model <provider/modelId>` | 为本次进程指定模型 |
| `--thinking <level>` | 指定思考等级 |
| `--file <path>` | 添加入站附件；可重复使用 |

示例：

```bash
pnpm dev:cli ask --no-session --json \
  --model anthropic/claude-sonnet-4-5 \
  --thinking high \
  --file ./README.md \
  "审查这个文件"
```

认证过程中，TTY 环境支持 password、select、text 和 manual code 续接；秘密输入关闭回显。进度写入 stderr，不污染普通 stdout 或 `--json` 输出。非 TTY 环境不会自动确认或伪造认证输入。

## Session 语义

| 模式 | 读取历史 | 保存 JSONL | 适用场景 |
|------|----------|------------|----------|
| 默认 | 是 | 是 | 连续使用同一 CLI 用户会话 |
| `--no-session` | 否 | 否 | 脚本、CI、无痕的一次性分析 |

CLI 当前不提供显式 Conversation Scope，因此使用用户原有默认 sessions 目录；飞书 direct/group/thread 则使用独立 Scope 目录。详见 [Conversation Scope](../concepts/conversation-scope.md)。

## 与原生 pi 的对应关系

原生 pi 0.84.4 的近似命令是：

```bash
pi --no-session -p "你的任务描述"
```

其中：

- `-p` / `--print` 表示非交互执行后退出；单独使用时仍会保存 session；
- `--no-session` 使用内存 session，不加载或保存会话；
- 原生 pi 还提供 JSON/RPC 模式和更多终端参数。

DI 没有转发或模拟全部原生 pi CLI 参数。DI CLI 只暴露平台真实支持的参数，并额外复用身份、用户空间、Provider、命令、安全文件边界和 AdminService。pi 原生命令细节以随 0.84.4 包发布的 `docs/usage.md`、`docs/sessions.md`、`docs/json.md` 和 `docs/rpc.md` 为准。
