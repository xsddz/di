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

## 二、当前基础与风险

当前已经按内部 user ID 隔离：

- Home、workspace 和 inbox；
- pi agentDir、Session、模型配置、认证、Settings 和资源目录；
- Conversation Scope runtime、历史、队列和 abort 状态；
- 附件接收、文件发送确认和用户状态。

Agent `read/edit/write` 当前以用户完整 Home 为文件边界，相对路径从 workspace 解析，并阻止路径或符号链接逃到 Home 外。这也允许模型读取该用户 `.pi/agent/auth.json` 等内部秘密；当前不再额外裁剪该能力，风险由受信部署前提承担。

当前不因缺少沙箱而移除 pi 原生 Shell：Shell 以用户 workspace 为 cwd，可使用宿主已有的命令、语言环境和网络。所有用户 runtime 与 Extension 仍运行在同一个 daemon/宿主权限边界内，因此 cwd 不是隔离机制，Shell 或 Extension 可能访问其他用户 Home、服务配置、环境变量和宿主资源。当前形态要求用户、任务和用户可修改代码均被视为受信。

`!command`、`!!command` 已通过 pi 公共 `AgentSession.executeBash()` 作为渠道无关输入语义接入：前者输出进入后续模型上下文，后者记录到 Session 但从模型上下文排除。

## 三、目标边界

未来执行环境应满足：

1. 每个用户的执行环境只能看到该用户完整 Home；
2. 默认 cwd 是该用户 `workspace/`；
3. Shell、Node/Python 脚本、Package 安装和 Extension 代码进入同一用户执行边界；
4. 用户 A 的进程、文件和执行状态不能访问用户 B；
5. 执行环境可以提供受策略管理的网络和开发工具；
6. 具体采用容器、独立进程、虚拟机或其他机制，由后续安全专项决定。

完整 Home 的挂载或映射不能包含：

- 其他用户 Home；
- 服务级配置和管理数据；
- daemon 凭据与环境；
- 宿主目录或容器/进程管理接口。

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

- 文件外发必须由用户明确请求并确认；
- API Key/OAuth 不进入普通消息和 Session；
- Provider 等危险变更需要确认；
- 未知 Slash Command 不进入模型上下文；
- 管理员命令和用户状态检查；
- Conversation Scope 的会话隔离；
- 附件与资源使用上限。

当前 Agent 普通文件工具已可读取 `.pi/agent/auth.json`；未来若引入用户内部秘密最小权限，应作为独立产品策略评估，而不是跨用户沙箱的替代品。

## 六、完成判定

当前可以提供完整 pi Agent 工具能力，但不能把共享宿主 Shell/Extension 描述为严格多用户执行隔离。只有同时满足以下条件，才能宣称具备完整多用户执行边界：

- 用户完整 Home 的文件系统边界可验证；
- Shell、脚本、Package 和 Extension 执行均位于用户边界内；
- 进程、环境变量和网络不会跨用户或访问服务控制面；
- abort、清理和资源限制覆盖用户执行任务；
- 具备跨用户文件、进程、网络与秘密泄漏测试；
- 能够明确报告沙箱不可用时的降级状态。

在此之前，当前状态是 `user-home-scoped read/edit/write + trusted host Shell + trusted Extension`：功能开放，但用户内部秘密暴露和共享宿主执行风险由受信部署前提承担。