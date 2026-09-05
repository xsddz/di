# pi Agent Backend 集成映射

本文记录当前 `@earendil-works/pi-coding-agent` 0.84.4 如何支撑 DI 的 [Agent Backend 协议](../protocols/agent-backend.md)，用于 pi 升级、行为回归和未来替换评估。

> 本文是实现映射，不是稳定协议。pi API 或文件格式变化时应更新本文；Core 对 backend 的要求以协议文档为准。

## 一、当前集成状态

顶层 `AgentBackend` Port 和独立 `PiAgentBackend` 已落地。主要封装位置：

| 位置 | 职责 |
|------|------|
| `ports/agent/agent-backend.ts` | Core 使用的 `AgentBackend` 与用户绑定 `UserAgentRuntime` 接口 |
| `ports/agent/types.ts` | capability、认证、模型、会话和对话 DTO |
| `infrastructure/pi/agent/pi-agent-backend.ts` | pi runtime 缓存、队列、session、模型、思考、scope、认证、设置、资源命令和统计 |
| `infrastructure/pi/agent/pi-user-agent-runtime.ts` | 将多用户 pi 实现绑定为不可跨用户调用、可失效的用户 runtime handle |
| `infrastructure/pi/config/PiConfigService` | `ModelRuntime` 创建、全局/用户模型合并、默认模型；明确属于 pi implementation |
| `infrastructure/pi/config/PiCredentialStore` | 用户凭据优先、全局兜底、用户级写入和 logout 边界 |
| `application/CommandService` | 只依赖 Agent 与 Provider Port，负责命令参数与渠道交互适配 |
| `application/CoreService` | 纯 Port 驱动的身份、命令/聊天路由和结构化 action 分发 |
| `infrastructure/pi/PiService` | 默认 pi composition root，组装 pi Agent、Provider、Config 与 CoreService |

渠道 Adapter、application、domain 和 ports 均不直接依赖 pi；架构测试会阻止越层导入。替换实现可直接组装 `CoreService`，也可在渐进迁移时通过 `PiServiceOptions.backend` 替换 Agent。当前非 pi 参考验证实现与迁移边界见 [OpenAI-compatible Backend](./openai-compatible.md)；它不作为产品 Backend 开放。

## 二、Runtime 创建映射

```text
createAgentSessionRuntime()
  └─ runtimeFactory
      ├─ SettingsManager.create(cwd, agentDir)
      ├─ PiConfigService.createModelRuntime(userId)
      ├─ createAgentSessionServices()
      ├─ resolveModelScopeWithDiagnostics()
      └─ createAgentSessionFromServices()
```

关键约束：

- `cwd` 为用户 `workspace/`；
- `agentDir` 为用户 `.pi/agent/`；
- session 目录按 `user + conversation scope` 隔离；默认 scope 保持旧 sessions 路径兼容，direct/group/thread 使用 scope 哈希子目录；
- 自定义 provider 模型显式传给 session，避免 `unknown/unknown`；
- 同名 read/edit/write 用户 Home 边界工具和 `deliver_file` 通过 `customTools` 注入；
-内置工具集合遵循 pi 0.84.4：未配置时为 read/bash/edit/write，用户 `settings.json.defaultTools` 可选择全部八种内置工具；同名 Home 文件工具覆盖也遵循该设置；
- runtime 替换由 `AgentSessionRuntime` 管理。

## 三、能力映射

### 3.1 对话与生命周期

| DI 能力 | pi 0.84.4 API | 关键语义 |
|---------|---------------|----------|
| prompt | `AgentSession.prompt()` | 默认扩展资源命令；普通聊天显式关闭，已验证命令时开启 |
| 流式进度 | `AgentSession.subscribe()` | `message_update/text_delta` 转为完整正文快照 |
| abort | `session.abort()`、`abortCompaction()` | `/abort` 绕过普通用户队列 |
| Conversation Scope | 多组 `AgentSessionRuntime` + `SessionManager.create()` | 同一用户的 direct/group/thread 分别缓存、排队和持久化；ModelRuntime/Settings/Resource/workspace 仍按用户共享 |
| 新会话 | `AgentSessionRuntime.newSession()` | 替换当前 scope 的活动 session |
| 恢复 | `AgentSessionRuntime.switchSession()` | runtime 负责失效旧 session |
| reload | `AgentSession.reload()` | 重载扩展、Skill、Prompt、主题和上下文 |
| dispose | `AgentSessionRuntime.dispose()` | idle cache、logout、配置变更时释放 |
| read/edit/write | `createReadToolDefinition()`、`createEditToolDefinition()`、`createWriteToolDefinition()` | 保留 pi schema/渲染/截断/diff；相对路径从 workspace 解析，operations 允许当前用户完整 Home 并阻止跨 Home 与符号链接逃逸 |
| Agent Shell | pi 内置 `bash`/`powershell` 工具 | 是否启用由 `defaultTools` 决定，cwd 为用户 workspace；当前仍运行于共享 daemon 的宿主权限 |
| 用户 `!` / `!!` | `AgentSession.executeBash()` / `abortBash()` | `!` 输出进入后续模型上下文，`!!` 记录但 excludeFromContext；按当前 Scope 排队，支持流式进度和 `/abort` |

### 3.2 Session

| DI 能力 | pi API |
|---------|--------|
| 列表 | `SessionManager.list()` |
| 统计 | `AgentSession.getSessionStats()` |
| 名称 | `AgentSession.setSessionName()` |
| 分叉点 | `AgentSession.getUserMessagesForForking()` |
| 分叉 | `AgentSessionRuntime.fork(entryId)` |
| 克隆 | `runtime.fork(leafId, { position: "at" })` |
| 树 | `SessionManager.getTree()`、`getLeafId()` |
| 树导航 | `AgentSession.navigateTree()` |
| 分支摘要策略 | `SettingsManager.getBranchSummarySkipPrompt()` |
| 压缩 | `AgentSession.compact()` |
| 导出 | `exportToHtml()`、`exportToJsonl()` |
| 导入 | `AgentSessionRuntime.importFromJsonl()` |

`branchSummary.skipPrompt` 在 0.84.4 只有公开 getter，没有公开 setter，因此 DI `/settings` 不修改该项。

### 3.3 模型与思考

| DI 行为 | pi API | 0.84.4 语义 |
|---------|--------|-------------|
| 当前模型 | `session.model` | 当前活动 session 模型 |
| 当前 session 切换 | `setModel(model, { persist: false })` | 不修改默认模型 |
| 保存默认模型 | `setModel(model, { persist: true })` | 写 `defaultProvider/defaultModel` |
| 可用思考等级 | `getAvailableThinkingLevels()` | 模型相关，不使用固定全集 |
| 当前思考等级 | `session.thinkingLevel` | 当前 session |
| 切换思考等级 | `setThinkingLevel(level, { persist: false })` | 当前 session |
| 保存默认思考 | `setThinkingLevel(level, { persist: true })` | 写全局 `defaultThinkingLevel`，不是模型级默认值 |
| 模型 scope 解析 | `resolveModelScopeWithDiagnostics()` | 保留 pi 匹配和诊断规则 |
| runtime scope | `session.setScopedModels()` | 立即影响当前 runtime |
| 保存 scope | `SettingsManager.setEnabledModels()` | 全部启用写 `undefined` |

### 3.4 ModelRuntime 与认证

| DI 能力 | pi API |
|---------|--------|
| provider/model 列表 | `ModelRuntime.getProviders()`、`getAvailable()`、`getAvailableSnapshot()` |
| 模型定位 | `getModel(provider, modelId)` |
| 认证状态 | `getProviderAuthStatus()`、`checkAuth()`、`hasConfiguredAuth()` |
| 登录方式 | provider `auth.oauth` / `auth.apiKey` |
| 登录 | `ModelRuntime.login()` |
| 登出 | `ModelRuntime.logout()` |
| 用户凭据列表 | `ModelRuntime.listCredentials()` |
| catalog refresh | `ModelRuntime.refresh()` |

认证交互映射：

| pi `AuthEvent` | DI/渠道 |
|----------------|---------|
| `auth_url` | 显示授权 URL 与说明 |
| `device_code` | 显示 user code 和 verification URI |
| `info` | 显示非敏感说明和链接 |
| `progress` | 请求级进度卡片 |
| `secret` prompt | 通过 `PlatformRequestContext.requestSecret()`；飞书使用 password form，CLI 使用无回显 TTY |
| `select` / `manual_code` / text prompt | 通过 `requestInput()`；飞书受控表单、CLI 同进程 TTY，均不转换成普通消息 |

### 3.5 设置

当前 `/settings` 白名单：

| DI 设置 | pi API | Core 是否额外消费 |
|---------|--------|--------------------|
| `autoCompact` | `session.setAutoCompactionEnabled()` | pi session 直接生效 |
| `autoRetry` | `setRetryEnabled()`、`setAutoRetryEnabled()` | pi session 直接生效 |
| `blockImages` | `SettingsManager.setBlockImages()` | 是；DI 图片进入 `prompt()` 前再次读取并阻断 |
| `enableSkillCommands` | `setEnableSkillCommands()` | 是；决定 `/skill:name` 是否进入命令路由 |

未开放的 TUI-only 或未真实消费设置见 `feature-status.md`。

### 3.6 Prompt、Skill 与 Extension

| DI 能力 | pi API/行为 |
|---------|-------------|
| Prompt Template 列表 | `session.promptTemplates` |
| Skill 列表 | `resourceLoader.getSkills()` |
| Extension command | `session.extensionRunner.getRegisteredCommands()` |
| 冲突别名 | `ResolvedCommand.invocationName` |
| 执行 | `session.prompt(text, { expandPromptTemplates: true })` |

路由前 Core 先验证命令真实注册。未知 slash command 不传给模型。

### 3.8 错误归一化

`PiAgentBackend` 在统一用户队列边界保留既有 `BackendError`，并将 pi 原始异常机械归类为模型、认证、请求被 Provider 拒绝、session、忙碌、取消或 `backend.unknown` 等稳定 code。Provider 的一般 400/405/406/409/422 映射为 `backend.request_rejected`；用户消息保留 pi/Provider 返回的原始错误文本，不按正文推测原因或提供配置结论。本地原异常作为 `cause` 保留；默认日志不打印 cause 与堆栈，设置 `DI_DEBUG_ERRORS=1` 才在受控调试环境记录。队列外的认证能力与 logout 缺凭据同样显式返回稳定 code。

### 3.7 统计

权威总计使用 `AgentSession.getSessionStats()`。provider/model 归因和 cache re-billed 需要读取公开 `SessionManager.getEntries()`。

pi 0.84.4 内部存在 `getUsageCostBreakdown()`、`computeCacheWaste()`，但未从包 exports 公开；DI 不导入私有路径，而是按相同 0.84.4 展示公式做只读投影，并通过测试防止口径漂移。

## 四、文件格式依赖

| 文件 | 当前作用 | 替换/升级风险 |
|------|----------|---------------|
| `.pi/agent/settings.json` | 默认模型、思考、scope、安全设置 | 中高；setter 语义变化会影响命令行为 |
| `.pi/agent/models.json` | 用户自定义 provider/model | 高；schema/API 枚举变化影响加载 |
| `.pi/agent/models.merged.json` | DI 合并后的 runtime 输入 | 中；属于 DI 生成物 |
| `.pi/agent/auth.json` | 用户凭据 | 很高；不得自行迁移秘密格式 |
| session JSONL v3 | 会话、树、usage、导入导出 | 很高；恢复和统计依赖 |
| `models-store.json` | 用户 catalog cache | 低到中；可重建但版本要隔离 |

替换 backend 时，协议不要求继续使用这些格式。当前迁移器把活动分支投影为稳定的线性用户/助手文本、名称、模型引用和时间；不声称无损迁移 pi 树、工具和 Extension 私有状态。

## 五、pi 命令映射

| pi 命令 | DI 状态 | 映射 |
|---------|---------|------|
| `/new` | 已接通 | runtime `newSession()` |
| `/compact` | 已接通 | session `compact()` |
| `/resume` | 已接通 | `SessionManager.list()` + runtime switch |
| `/model` | 已接通 | `setModel()`，区分 persist |
| `/thinking` | 已接通 | `setThinkingLevel()`，区分 persist |
| `/scoped-models` | 已接通 | `setScopedModels()` + `setEnabledModels()` |
| `/session` | 已接通 | stats + entries 展示投影 |
| `/name` | 已接通 | `setSessionName()` |
| `/fork` / `/clone` | 已接通 | runtime fork |
| `/tree` | 已接通 | tree + navigate + branch summary |
| `/export` / `/import` | 已接通 | pi 原生格式，Core 限制 workspace |
| `/reload` | 已接通 | session reload |
| `/provider auth` / `/provider logout` | 已接通 | 用户层统一入口，底层复用 pi login/logout；OAuth、device code、API Key、select、text 与 manual code 均可通过请求级控制面续接 |
| `/settings` | 安全白名单 | 只开放当前服务真实消费的公开 setter |
| `!command` / `!!command` | 已接通 | Core 直接调用 `AgentSession.executeBash()`；不是 slash command 或模型 prompt |
| `/hotkeys`、`/quit`、`/copy`、`/trust` | 不迁移 | TUI/终端专属或无安全渠道等价能力 |

DI `/provider`、`/admin`、远程 `/abort` 是 pi 缺失的服务能力。

## 六、直接耦合点清单

升级 pi 时重点检查：

1. `PiAgentBackend.SessionLike` 对 `AgentSession` 结构的投影；
2. `AgentSessionRuntime` 的 session 替换和 dispose 行为；
3. `runtime.services` 中 `modelRuntime/settingsManager/resourceLoader`；
4. `AgentSessionEvent` 的 `message_update` 与 tool event；
5. `SessionEntry`、Assistant usage、`responseModel` 和时间戳；
6. `ModelRuntime.login()` 的 prompt/event 类型；
7. `setModel()`、`setThinkingLevel()` 的 persist 语义；
8. `resolveModelScopeWithDiagnostics()` 的 pattern 规则；
9. Prompt/Skill/Extension 的分发优先级；
10. `models.json`、`auth.json`、settings 和 session JSONL schema。

## 七、升级影响矩阵

| pi 接口/格式 | 风险 | 必测行为 |
|-------------|------|----------|
| runtime factory API | 高 | new/resume/fork/import 后旧 session 失效 |
| `setModel()` | 高 | 当前切换与默认持久化分离 |
| `setThinkingLevel()` | 高 | 当前等级、全局默认、可用等级 |
| `setEnabledModels()` | 中高 | 全部启用删除字段、诊断保留 |
| `ModelRuntime.login/logout` | 高 | OAuth/device、secret 阻断、用户 logout |
| `navigateTree()` | 高 | no-summary、summary、自定义指令、abort |
| session entries | 很高 | stats、cache re-billed、导入、恢复 |
| resource commands | 高 | 内置优先、invocationName、Skill 开关、未知命令 |
| SettingsManager | 中高 | 白名单设置即时/持久化效果 |
| credential store contract | 很高 | 用户优先、全局兜底、写用户层 |

## 八、升级流程

1. 固定目标 pi 版本并阅读完整 release notes/API 文档；
2. 对照“直接耦合点”和升级矩阵检查类型与行为；
3. 运行 TypeScript build；
4. 运行 Agent Backend 协议符合性测试；
5. 运行 pi 专属 fixture：settings/models/auth/session；
6. 与 pi TUI 同名命令做行为快照对比；
7. 验证多用户隔离、abort、文件确认和 secret redaction；
8. 更新本文版本、差异和已知限制后再发布。

## 九、替换 pi 的评估

替换实现至少需要提供：

- 用户 runtime 和持久化 session；
- 模型、认证、思考和 scope；
- 工具与文件工作区；
- compaction、tree、fork/import/export（或明确降级 capability）；
- Prompt/Skill/Extension 的替代机制或 capability=false；
- 现有 pi 用户数据迁移方案。

当前 Agent 与 Provider Port、用户 runtime 和 composition root 已提取，application/domain 不依赖 pi；OpenAI-compatible 参考实现与 pi 共同通过核心符合性套件，并已验证有界双向 Session 迁移。完整替换仍可能因 pi tree、工具结果、图片/思考块、compaction、Extension 状态和重新认证而产生能力降级；协议提供可枚举、可预检的迁移边界，不承诺零成本或无损替换。
