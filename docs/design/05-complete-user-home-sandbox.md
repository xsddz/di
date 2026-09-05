# 完整 User Home 执行沙箱设想

> 状态：未来设计参考，尚未实现，不构成当前安全承诺。当前事实以[功能状态](../feature-status.md)和代码为准。

## 一、目标

每个 DI 用户应拥有一个完整且独立的执行世界，而不是一个长期受限的文件工具目录：

```text
User Execution Environment
└── user home
    ├── .pi/agent/     # session、模型、认证、设置和用户资源
    └── workspace/     # 默认 cwd、项目和附件
```

最终隔离单位是“用户完整 Home + 该用户的代码执行环境”。`workspace/` 是默认工作目录，不是最终用户能力上限。

## 二、当前基础与过渡限制

当前已经按内部 user ID 隔离：

- Home、workspace 和 inbox；
- pi agentDir、Session、模型配置、认证、Settings 和资源目录；
- Conversation Scope runtime、历史、队列和 abort 状态；
-附件接收、文件发送确认和用户状态。

当前所有用户 runtime 仍运行在同一个 daemon 进程中，尚无 OS 级进程、文件系统和网络隔离。因此存在两项过渡限制：

| 当前限制 | 原因 |
|----------|------|
| Agent `read/edit/write` 只访问 workspace | 防止宿主进程内的工具越过用户文件边界或直接接触认证等内部状态 |
| `bash`、`powershell`、`!command`、`!!command` 禁用 | 宿主 Shell 不能由 cwd 或命令过滤形成多用户隔离 |

用户即使可信，模型仍可能受到仓库内容、依赖脚本或外部内容影响。直接取消以上限制只能扩大功能，不能继续宣称任意代码受当前多用户边界约束。

## 三、目标边界

未来执行环境应满足：

1.每个用户的执行环境只能看到该用户完整 Home；
2.默认 cwd 是该用户 `workspace/`；
3. Shell、Node/Python 脚本、Package 安装和 Extension 代码进入同一用户执行边界；
4.用户 A 的进程、文件和执行状态不能访问用户 B；
5.执行环境可以提供受策略管理的网络和开发工具；
6.具体采用容器、独立进程、虚拟机或其他机制，由后续安全专项决定。

完整 Home 的挂载或映射不能包含：

-其他用户 Home；
-服务级配置和管理数据；
- daemon 凭据与环境；
-宿主目录或容器/进程管理接口。

## 四、控制面与执行面

建议保持以下职责分离：

```text
Daemon / Core control plane
├──渠道身份与内部 user ID
├── Conversation Scope
├──用户启停与管理员权限
├──结构化确认、秘密输入和文件外发
└──调度用户执行环境

User execution environment
├──该用户 pi runtime 与用户资源执行
├── read/edit/write
├── Shell 与脚本
├── Package/Extension 代码
└──受策略管理的网络访问
```

如果 Extension 仍在共享 daemon 中执行，仅把 Shell 放入隔离环境并不能形成完整用户执行边界。整体沙箱化应覆盖所有不可信或用户可修改的代码执行入口。

## 五、沙箱完成后仍保留的产品规则

沙箱解决跨用户和宿主执行隔离，不替代产品授权规则。以下机制仍应保留：

-文件外发必须由用户明确请求并确认；
- API Key/OAuth 不进入普通消息和 Session；
- Provider 等危险变更需要确认；
-未知 Slash Command 不进入模型上下文；
-管理员命令和用户状态检查；
- Conversation Scope 的会话隔离；
-附件与资源使用上限。

是否允许 Agent 普通文件工具直接读取 `.pi/agent/auth.json`，仍属于用户世界内部的秘密权限策略，不应仅因文件已位于沙箱中而默认开放。

## 六、完成判定

只有同时满足以下条件，才能移除当前过渡限制并仍宣称具备完整多用户隔离：

-用户完整 Home 的文件系统边界可验证；
- Shell、脚本、Package 和 Extension 执行均位于用户边界内；
-进程、环境变量和网络不会跨用户或访问服务控制面；
- abort、清理和资源限制覆盖用户执行任务；
-具备跨用户文件、进程、网络与秘密泄漏测试；
-无沙箱或沙箱不可用时安全回退为禁用执行能力。

在此之前，当前 `workspace-only file tools + shell disabled + trusted Extension` 是明确的过渡状态。