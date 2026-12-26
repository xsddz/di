# pi Agent Backend 实现（`pi 1.10.0`）

本文说明 DI 默认产品后端（`packages/core/src/infrastructure/pi/`）如何基于 `@earendil-works/pi-coding-agent` `1.10.0` 实现核心协议，并记录防腐蚀层、文件格式依赖与低成本升级清单。

> 本文是实现映射，不是稳定协议；Core 对引擎的需求以 [docs/protocols/](../protocols/README.md) 为准。

---

## 一、实现的协议与模块定位

| 实现的协议 | 代码位置 | 职责 |
|-----------|----------|------|
| [Agent Backend 协议](../protocols/agent-backend.md)（含 `AgentDataMigration`） | `infrastructure/pi/agent/pi-agent-backend.ts`、`pi-user-agent-runtime.ts`、`pi-user-home-tools.ts` | 每用户+Scope runtime 缓存、队列、会话/树/压缩/导出、模型/思考/scope、登录/登出、安全设置、资源命令与 Home 边界文件工具 |
| [Provider Management 协议](../protocols/provider-management.md) | `infrastructure/pi/provider/pi-provider-service.ts` | 用户级自定义/内置覆盖供应商配置、安全模型自动发现、确认草稿持久化与原子回滚 |
| [管理与运维协议](../protocols/administration.md)（`GlobalModelCatalog`） | `infrastructure/pi/config/pi-config-service.ts`、`pi-credential-store.ts` | 全局模型/自定义供应商/凭据管理、全局+用户双层配置合并与热刷新 |
| [管理与运维协议](../protocols/administration.md)（`RuntimeAdministration`） | `infrastructure/pi/agent/pi-agent-backend.ts` | 跨用户列出活动 runtime、强制中止与缓存失效 |
| **单一防腐蚀适配层** | `infrastructure/pi/sdk/pi-sdk.ts` | **全仓唯一允许导入 `@earendil-works/*` 的文件**，收口全部运行时导入与强类型 |
| **默认组合根** | `infrastructure/pi/pi-service.ts` | 将上述实现（及可选 Linux `os-user` 隔离代理）组装进 `CoreService` |

架构测试（[architecture.test.ts](../../packages/core/test/architecture.test.ts)）强制保证：`ports/domain/application` 零 `infrastructure` 依赖；所有 `@earendil-works/*` 导入只存在于 `infrastructure/pi/sdk/`；`infrastructure/pi/` 禁止使用 `as unknown as`。

---

## 二、Runtime 创建与凭据安全边界

```text
createAgentSessionRuntime()
  └─ runtimeFactory
      ├─ SettingsManager.create(cwd, agentDir)
      ├─ PiConfigService.createModelRuntime(userId)   // allowModelNetwork: false, refreshOnCreate: true（离线水合认证快照）
      ├─ createAgentSessionServices()
      ├─ resolveModelScopeWithDiagnostics()
      └─ createAgentSessionFromServices()
```

关键约束：

- `cwd` 为用户 `workspace/`，`agentDir` 为用户 `.pi/agent/`；
- Session 目录按 `user + ConversationScope` 隔离（默认 Scope 兼容旧目录，`direct`/`group`/`thread` 使用哈希子目录）；
- 同名 `read`/`edit`/`write` 用户 Home 边界工具（自动将 `~/` 展开到当前用户 `homeDir`、仅读前 64 字节精准 MIME 探测）和 `deliver_file` 通过 `customTools` 注入；
- 内置渐进式使用指南技能 `di-guide`（`infrastructure/pi/agent/di-guide-skill.ts`）原子同步到 `<userHome>/.cache/di/skills/di-guide/SKILL.md` 并经 `additionalSkillPaths` 注入，不污染 `~/.pi/agent/` 且允许用户同名覆盖；
- `entryConfigVersion()` 对全局配置及 `AGENTS.md` / `SYSTEM.md` / `APPEND_SYSTEM.md` 计算 stat 指纹，文件修改后下一轮自动感知刷新（内存/ephemeral 会话原地 `reload()` 不丢上下文）；
- 内置工具集合遵循 `pi 1.10.0`：`settingsManager.getDefaultTools()` 支持 `+name` / `-name` 增量修饰符；
- **凭据安全边界（`PiCredentialStore`）**：用户凭据优先、全局凭据兜底；用户覆写某供应商 `baseUrl` 时严禁回落到全局凭据（防止 `none` 模式下经 `/provider edit` 外泄全局 Key）；用户未写 `baseUrl` 的配置合并时保留全局/代理 `baseUrl`；全局 OAuth 刷新支持 `none` 与 `os-user` 双模式且绝不写入用户 `auth.json`；每路径写链串行原子落盘。

---

## 三、能力映射

### 3.1 对话、生命周期与工具

| DI 能力 | pi 1.10.0 API | 关键语义 |
|---------|---------------|----------|
| prompt | `AgentSession.prompt()` | 普通聊天显式关闭模板展开，已验证资源命令时开启 |
| 流式进度 | `AgentSession.subscribe()` | `message_update/text_delta` 转为完整正文快照 |
| abort | `session.abort()`、`abortCompaction()`、`abortBash()`、`abortBranchSummary()` | `/abort` 绕过队列立即中止（含冷启动、分支摘要与登录 `AbortController`） |
| Conversation Scope | 多组 `AgentSessionRuntime` + `SessionManager.create()` | 同用户的 `direct`/`group`/`thread` 分别缓存、排队与持久化；空闲清理器避开在途操作与排队任务 |
| 新会话 / 恢复 / 重载 / 销毁 | `newSession()` / `switchSession()` / `reload()` / `dispose()` | 替换失败时剔除损坏缓存；`shutdown()` 先中止全部在途操作 |
| `read` / `edit` / `write` | `createRead/Edit/WriteToolDefinition()` | 保留 pi schema/渲染/截断/diff；校验规范 `realpath` 限制在当前用户 Home 内并防符号链接逃逸 |
| Agent Shell | pi 内置 `bash`/`powershell` 工具 | 是否启用由 `defaultTools` 决定，cwd 为用户 workspace；`none` 模式运行在宿主权限，`os-user` 模式运行在 `setpriv` 降权 `di _worker` 内 |
| 用户 `!` / `!!` | `AgentSession.executeBash()` / `abortBash()` | `!` 进入后续模型上下文，`!!` 记录但 `excludeFromContext`；按当前 Scope 排队并支持流式进度和 `/abort` |

### 3.2 Session 与会话树

| DI 能力 | pi API | 备注 |
|---------|--------|------|
| 列表 / 统计 / 命名 | `SessionManager.list()`、`getSessionStats()`、`setSessionName()` | 统计投影覆盖 `UsageEntry` 与 `context_edit`，与 `pi-sdk-contract.test.ts` 对齐 |
| 分叉 / 克隆 | `getUserMessagesForForking()`、`runtime.fork(entryId)`、`fork(leafId, { position: "at" })` | 克隆/分叉未落盘时正确清理 `.active-session.json` 指针 |
| 树与导航 | `SessionManager.getTree()`、`getLeafId()`、`navigateTree()`、`getBranchSummarySkipPrompt()` | `branchSummary.skipPrompt` 在 1.10.0 仅公开 getter，故 `/settings` 不提供修改 |
| 压缩 / 导出 / 导入 | `compact()`、`exportToHtml()`、`exportToJsonl()`、`importFromJsonl()` | 导入前重写异机 `cwd` 至当前 `workspaceDir` 并拒绝临时内存模式 |

### 3.3 模型、思考、认证、设置与资源命令

| 领域 | pi 1.10.0 API 与语义 |
|------|----------------------|
| 模型与思考 | `setModel(model, { persist })` + `setThinkingLevel(level, { persist })`（`persist: true` 时显式 `flush()`）；`getAvailableThinkingLevels()` 动态返回当前模型支持等级 |
| 模型作用域 | `resolveModelScopeWithDiagnostics()` + `session.setScopedModels()` + `SettingsManager.setEnabledModels()`（全部启用写 `undefined`） |
| ModelRuntime 与认证 | `getProviders()`、`getAvailable()`、`getProviderAuthStatus()`、`login()`、`logout()`、`listCredentials()`；`AuthEvent`（`auth_url` / `device_code` / `info` / `progress`）与 prompt 适配至 [认证输入控制面](../protocols/secret-input.md) |
| 安全设置白名单 | `autoCompact`、`autoRetry`、`blockImages`（Core 发送图片前再次拦截）、`enableSkillCommands`（Core 路由 `/skill:name` 前再次校验） |
| 资源命令 | `session.promptTemplates`、`resourceLoader.getSkills()`、`extensionRunner.getRegisteredCommands()`（含 `invocationName` 冲突别名）；未知 slash command 由 Core 拦截不进模型 |
| 错误归一化 | 保留 `BackendError`；网络异常优先于 abort 分类；Provider 4xx 归为 `backend.request_rejected`；对用户消息脱敏宿主机路径与代理 URL；仅 `DI_DEBUG_ERRORS=1` 记录本地 cause 与堆栈 |

---

## 四、文件格式依赖

| 文件 | 作用 | 升级风险 |
|------|------|----------|
| `.pi/agent/settings.json` | 默认模型、思考、scope、安全设置 | 中高 |
| `.pi/agent/models.json` | 用户自定义 provider/model | 高 |
| `.pi/agent/models.merged.json` | DI 合并后的 runtime 输入（`os-user` 模式下仅含指向代理的脱敏视图） | 中 |
| `.pi/agent/auth.json` | 用户凭据（`0600`） | 很高（禁止跨格式迁移） |
| session JSONL v3 | 会话、树、usage、导入导出 | 很高 |
| `models-store.json` | 用户 catalog cache | 低到中 |

---

## 五、直接耦合点与低成本升级流程

全仓 pi 依赖收口在 `infrastructure/pi/sdk/pi-sdk.ts`，升级流程无需大动干戈：

1. **升级依赖**：更新 `packages/core/package.json` 的 `@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`（与 `typebox`），执行 `pnpm install` 并核对 `CHANGELOG.md`；
2. **编译收口**：运行 `pnpm typecheck`，所有导出/签名变更直接定位在 `pi-sdk.ts` 与实现适配点；
3. **自动回归**：运行 `pnpm test`——由 [architecture.test.ts](../../packages/core/test/architecture.test.ts) 守边界、[pi-sdk-contract.test.ts](../../packages/core/test/pi-sdk-contract.test.ts) 守核心语义（模型持久化/思考/scope/设置/资源/reload/shell/树/导出/统计口径）、[pi-agent-integration.test.ts](../../packages/core/test/pi-agent-integration.test.ts) 守端到端 Conformance 与双向迁移；
4. **单文件二进制验证**：运行 `pnpm test:binary`（验证 Bun `--compile` 嵌入式导出模板/主题/photon wasm 与外部 TypeScript Extension）；
5. **同步文档**：更新本文版本号与升级记录。

### `0.84.4 → 1.10.0` 升级记录

- 收口全部 `@earendil-works/*` 导入至 `infrastructure/pi/sdk/pi-sdk.ts`，移除 `SessionLike` 与全部 `as unknown as`；
- 适配 `0.87.0` 新增的 `context_edit` 与 `1.8.0` 新增的 `usage` 条目；`SessionManager.open()` 显式传 `sessionsDir`；
- `defaultTools` 自动兼容 `+name`/`-name` 增量修饰符；动态透传内置 Provider（无硬编码旧 Provider ID）；
- Bun 单文件构建开启 `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`，并支持离线嵌入运行时资源目录与 `photon_rs_bg.wasm`。

非 pi 参考实现与替换评估见 [OpenAI-compatible 参考实现](./openai-compatible-backend.md)。
