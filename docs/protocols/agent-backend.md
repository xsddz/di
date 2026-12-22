# Agent Backend 协议

本文定义 DI Core 对底层 Agent 引擎的稳定能力需求。pi 是当前第一个实现，但本协议不以 pi 的类名、TUI 控件或配置文件结构作为抽象边界。

> 状态：v1。`AgentBackend`、用户绑定 `UserAgentRuntime`、组合子 Port、capability、稳定错误、默认 pi 实现、非 pi 参考验证实现、通用核心符合性套件与会话迁移协议均已落地。

## 一、目标与边界

```text
CommandService / ServiceFacade / AdminService
                    │
                    ▼
              AgentBackend
                    │
          ┌─────────┴─────────┐
          ▼                   ▼
    PiAgentBackend       OpenAICompatibleBackend
```

Agent Backend 负责：

- 每用户 runtime 生命周期；
- 对话、流式进度、终止与压缩；
- session 创建、恢复、导入、导出、分叉、克隆和树导航；
- 模型、思考等级与模型作用域；
- 认证与安全交互；
- 用户安全设置；
- Prompt Template、Skill 和 Extension command；
- 会话统计与底层资源重载。

Agent Backend 不负责：

- 管理员运维命令；活动 runtime 的跨用户查询、abort 和 invalidate 由独立 [RuntimeAdministration](./administration.md) Port 表达；
- 渠道 SDK、卡片、回复关联和附件上传下载；
- 平台身份映射；
- 用户 home 的平台级授权策略；
- 管理员权限；
- 文件外发确认；
- DI 命令文案与渠道降级渲染。

## 二、能力声明

实现必须提供可序列化 capability：

```ts
interface AgentBackendCapabilities {
  sessions: {
    persistent: boolean;
    newSession: boolean;
    naming: boolean;
    statistics: boolean;
    resume: boolean;
    tree: boolean;
    fork: boolean;
    import: boolean;
    export: Array<"html" | "jsonl">;
  };
  conversation: {
    streaming: boolean;
    abort: boolean;
    compaction: boolean;
    images: boolean;
    directShell: boolean;
  };
  models: {
    selection: boolean;
    persistentDefault: boolean;
    thinking: boolean;
    scopedModels: boolean;
  };
  authentication: Array<"oauth" | "device_code" | "api_key" | "ambient">;
  settings: boolean;
  resources: {
    promptTemplates: boolean;
    skills: boolean;
    extensionCommands: boolean;
    reload: boolean;
  };
}
```

Core 必须依据 capability 决定命令可用性和降级，不得根据 backend 名称写特例。

## 三、生命周期协议

### 3.1 Backend

```ts
interface AgentBackend {
  readonly id: string;
  readonly capabilities: AgentBackendCapabilities;

  openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime>;
  shutdown(): Promise<void>;
}
```

`OpenUserRuntimeInput` 包含内部 `userId`、用户工作目录 `workspaceDir`、Agent 配置目录 `agentDir`，以及可选字段：

```ts
interface OpenUserRuntimeInput {
  userId: string;
  workspaceDir: string;
  agentDir: string;
  conversationScope?: ConversationScope;
  /** 接入实例级默认模型（"provider/modelId"），仅在用户尚未持久化有效默认模型时生效。 */
  preferredDefaultModel?: string;
  /** true 时仅使用内存 Session，不落盘 JSONL。 */
  ephemeral?: boolean;
  /** true 时强制开启独立新持久化会话（如 `di ask`）；省略时自动续接当前 Scope 上次会话。 */
  freshSession?: boolean;
}
```

Scope 只有 `direct/group/thread` 与 opaque ID，不包含 SDK 对象；Backend 必须校验长度，并使用哈希等安全目录映射，不把原始渠道 ID 直接作为文件名。

### 3.2 User Runtime

```ts
interface UserAgentRuntime extends
  ConversationPort,
  SessionPort,
  ModelPort,
  AuthenticationPort,
  SettingsPort,
  ResourceCommandPort {
  readonly userId: string;
  readonly conversationScope?: ConversationScope;
  readonly backendId: string;
  readonly capabilities: AgentBackendCapabilities;

  invalidate(): Promise<void>;
  dispose(): Promise<void>;
}
```

要求：

- 同一 `user + scope` 必须复用稳定 handle，不同 scope 必须使用独立 runtime、session 目录、队列和 abort；
- 用户级模型、认证、设置、资源和 workspace 可在 scope 间共享，配置变更必须使该用户所有 scope 缓存失效；
- 同一 scope runtime 的替换必须原子化，旧 runtime 不得继续接受请求；
- `dispose()` 必须可重复调用；
- runtime 不得跨用户共享 session、settings 或 credential 可变状态；
- Core 可以缓存 runtime，但 backend 不得依赖渠道请求对象长期存活。

## 四、对话协议

```ts
interface ConversationPort {
  chat(
    text: string,
    onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>,
    images?: BackendImageInput[],
    expandPromptTemplates?: boolean,
  ): Promise<ChatReply>;
  executeShell(
    command: string,
    excludeFromContext: boolean,
    onProgress?: (text: string) => Promise<void>,
  ): Promise<DirectShellResult>;
  abort(): Promise<AbortResult>;
  compact(instructions?: string): Promise<CompactResultInfo>;
}
```

### 4.1 输入与直接 Shell

- `images` 中 `data` 为受大小约束的 base64；backend 不接收渠道 `file_key`；
- Core 在调用前完成用户权限、数量、总大小和 MIME 校验；
- `expandPromptTemplates` 只允许在 Core 已确认命令真实注册后开启；
- Core 在普通模型和 slash-command 路由前识别 `!command` 与 `!!command`，不会把原始输入作为模型 prompt。`!` 的结果记录到当前 `user + ConversationScope` Session 并进入后续模型上下文；`!!` 同样记录，但标记 `excludeFromContext`。直接 Shell 与当前 Scope 共用队列和 abort，渠道只负责展示结构化进度与最终结果。

### 4.2 进度

`onProgress(text, meta?)` 中的 `text` 是截至当前的完整正文快照（非单个 token），`meta` 可携带当前工具活动或阶段说明。进度失败不得使最终模型结果失败；最终结果必须覆盖中间快照。

### 4.3 结果

`ChatReply` 包含正文 `text`、是否由模型生成助手消息、是否中止以及可选的模型与上下文用量元数据。本地 Extension command 没有生成 assistant message 时，Core 不得复用旧回复或伪造模型元数据。

## 五、Session 协议

`SessionPort` 定义在 `packages/core/src/ports/agent/agent-backend.ts`，包含：

- 会话列表与状态：`listSessions()`、`getSessionStats()`、`getSessionName()`、`setSessionName(name)`；
- 创建与恢复：`resetSession()`、`resumeSession(sessionId)`；
- 分叉与克隆：`listForkPoints()`、`forkSession(entryId)`、`cloneSession()`；
- 会话树：`listTreePoints()`、`getBranchSummarySkipPrompt()`、`navigateTree(entryId, options?)`；
- 导入导出：`exportSession(outputPath, format)`、`importSession(inputPath)`。

### 5.1 列表与恢复

- 列表按最近修改时间排序；
- 恢复必须替换当前活动 runtime session；
- 模糊 session ID 匹配由 Core 负责，backend 接收确定 ID；
- backend 需要区分不存在、格式不兼容和工作目录缺失。

### 5.2 分叉与克隆

- `forkSession(entryId)` 从指定历史用户消息之前创建独立 session；
- `cloneSession()` 从当前叶节点创建独立 session；
- 结果可以携带待编辑文本，不得自动再次提交。

### 5.3 会话树

`getBranchSummarySkipPrompt()` 为 `true` 时默认不生成摘要并直接导航；自定义摘要指令原样传给 `navigateTree()`，不由 Core 自行总结。

### 5.4 导入导出

- 输入输出路径必须由 Core/UserSpace 解析并限制在用户 workspace（`os-user` 模式下经 `UserSpaceDriver` 在降权 Worker 内解析）；
- backend 只接收已授权路径；
- 导入是替换当前活动 session 的危险操作，必须由 Core 先确认；
- 格式属于 capability，不支持时返回明确错误。

## 六、模型与思考协议

```ts
interface ModelPort {
  listModels(): Promise<ModelInfo[]>;
  switchModel(provider: string, modelId: string, persist?: boolean): Promise<ModelInfo>;
  getThinking(): Promise<ThinkingInfo>;
  setThinking(level: ThinkingLevel, persist?: boolean): Promise<ThinkingInfo>;
  getModelScope(): Promise<ModelScopeInfo>;
  toggleScopedModel(provider: string, modelId: string): Promise<ModelScopeInfo>;
  setModelScope?(modelRefs: string[], persist: boolean): Promise<ModelScopeInfo>;
  saveModelScope(): Promise<ModelScopeInfo>;
  resetModelScope(persist: boolean): Promise<ModelScopeInfo>;
}
```

### 6.1 模型选择

- `persist = false`：只影响当前 session；
- `persist = true`：同时保存后续新 session 使用的默认模型（需校验 `capabilities.models.persistentDefault`）；
- 选择前必须验证模型存在、在当前 scope 内且认证可用。

### 6.2 思考等级

必须返回当前模型实际支持的等级，不得展示固定全集。协议区分当前 session、全局默认值和模型级默认值；实现能力不足时必须明确声明。

### 6.3 模型作用域

- runtime scope 变化立即影响当前模型选择/循环；
- 持久化必须是显式操作；
- 全部启用等价于清除持久化 scope，而不是保存完整模型列表；
- 解析失败和无匹配必须返回诊断，不得静默发明模型。

## 七、认证协议

```ts
interface AuthenticationPort {
  listLoginMethods(): Promise<LoginMethodInfo[]>;
  login(
    providerId: string,
    type: "api_key" | "oauth",
    prompt: (request: BackendAuthPrompt) => Promise<string>,
    notify: (event: BackendAuthEvent) => Promise<void>,
  ): Promise<LoginMethodInfo>;
  listStoredCredentials(): Promise<StoredCredentialInfo[]>;
  logout(providerId: string): Promise<StoredCredentialInfo>;
}
```

安全要求：

- secret、API Key、manual code 不得进入普通聊天、Agent prompt、session 或普通日志；
- OAuth URL、device code 和非敏感进度可以通过临时请求上下文展示（仅限私聊，禁止在群聊泄露）；
- 用户层 `/provider logout` 只删除当前用户存储凭据，不得删除全局共享或环境认证；
- credential、provider definition、当前模型选择是三个独立概念；
- backend 的凭据操作必须串行化并保持原子写入语义。

## 八、安全设置协议

`SettingsPort` 暴露 `getSafeSettings()` 与 `setSafeSetting(key, enabled)`。Core 只开放当前服务真实消费的白名单。每项设置必须定义：

- 数据类型与默认值；
- 是否即时影响当前 runtime；
- 是否持久化；
- 变更后是否需要 reload；
- backend 不支持时的行为。

模型、思考、scope 和认证不应重复塞入通用 settings。

## 九、资源命令协议

```ts
interface ResourceCommandPort {
  listResourceCommands(): Promise<ResourceCommandInfo[]>;
  hasResourceCommand(name: string): Promise<boolean>;
  reload(): Promise<void>;
}
```

优先级：

1. DI 内置命令；
2. backend Prompt Template；
3. backend Extension invocation name；
4. backend Skill command；
5. 未知命令。

未知 slash command 必须在 Core 拦截，不得进入模型上下文。资源命令的模板替换、Skill 展开和 Extension handler 由 backend 执行。

## 十、统计协议

`SessionStatistics` 至少包括消息、工具、token 和费用总计。可选包括：

- provider/model 归因；
- cache read/write 与命中率；
- compaction/branch summary usage；
- cache re-billed。

总计必须来自 backend 权威统计；扩展归因必须记录算法版本，不能凭空估价。

## 十一、错误协议

建议稳定分类：

```text
backend.unavailable
backend.request_rejected
backend.unknown
runtime.invalidated
session.not_found
session.incompatible
model.not_found
model.out_of_scope
auth.required
auth.cancelled
operation.busy
operation.aborted
resource.command_not_found
capability.unsupported
```

`backend.request_rejected` 表示 Provider 以一般 4xx 拒绝请求，不包含认证失败、模型不存在或限流等已有专门分类。Backend 应保留底层接口返回的状态与错误正文作为用户可见错误消息，不自行总结、解释或推测原因；本地异常对象可作为 cause 保留。默认运行日志不得打印本地 cause 和堆栈；显式调试模式可在受控环境中记录。

## 十二、并发与安全

- 同一用户的普通操作由 Core 串行化；不同用户可以并行；
- abort 可以绕过普通队列并使旧排队请求失效；
- backend 不得跨用户泄漏 runtime、credential、session entry 或工具状态；
- 工具路径和文件外发由独立安全协议约束；Agent Backend 不得自动外发模型生成文件。

## 十三、符合性测试

通用套件分两层：

- `runBasicBackendConformance()`：所有实现的身份、handle、Scope、capability=false、dispose 和 shutdown；
- `runCoreBackendConformance()`：生产对话实现的流式快照、持久 Session、新建/恢复/命名、模型选择与 Scope 历史隔离。

参与核心替换验证的对话 Backend 最小能力是：流式对话与 abort、持久 Session、new/resume/name/statistics、模型选择和 Conversation Scope。pi 的 tree/fork/compact/resources/OAuth 等增强能力可通过 capability 声明，不要求第二实现伪造。

完整能力 Backend 还应按其 capability 通过：

1. runtime 创建、替换、释放和跨用户隔离；
2. prompt、完整快照进度、最终覆盖和 abort；
3. new/resume/fork/clone/import/export；
4. compact 和 tree navigation；
5. 当前/默认模型与思考等级；
6. runtime/persisted model scope；
7. OAuth/device flow、secret 阻断和用户级 logout；
8. safe settings 的即时与持久化行为；
9. Prompt Template、Skill、Extension command 与未知命令；
10. session statistics；
11. 文件路径、凭据和错误脱敏。

## 十四、Backend 数据迁移

`AgentDataMigration` 使用 `di.agent-migration` v1 稳定包，在调用方明确提供的 `userId + ConversationScope` 内导出、预检和导入 Session。迁移包具有用于发现意外损坏的 SHA-256 完整性校验（不是身份签名），不包含服务器路径、Provider 配置或凭据。

当前可迁移字段：线性用户/助手文本、Session 名称、模型引用和时间。pi 分支树、工具详情、图片/思考块、compaction、Extension 私有状态不自动迁移，必须在 warning 中明确报告。目标模型不可用时预检告警并使用目标默认模型。批量导入失败必须清理本批已创建 Session，不留下部分结果。

Provider 配置继续由 Provider Management 管理；API Key/OAuth 必须在目标 Backend 重新配置。Backend 数据迁移不是用户 merge，不允许隐式改变用户或 Conversation Scope。

## 十五、当前成熟度

当前代码已经做到：

- 渠道不直接依赖 pi；
- `AgentBackend`、`UserAgentRuntime`、对话/session/模型/认证/设置/资源命令组合子 Port、capability 和稳定 `BackendError` 已落地；
- `CoreService` 与 `CommandService` 只依赖 Port；`PiService` 是位于 infrastructure 的默认 pi 组合根；
- `openUserRuntime()` 返回用户绑定 handle，重复 `dispose()` 安全，释放后操作返回 `runtime.invalidated`；
- 默认产品实现集中在 `packages/core/src/infrastructure/pi/agent/`；OpenAI-compatible 参考验证实现位于 `packages/core/src/infrastructure/openai-compatible/`，不依赖 pi 包，也不接入产品配置或部署入口；
- 命令帮助和执行入口会依据 capability 隐藏或拒绝不支持的会话、模型和对话能力；
- `BaseAgentBackend` / `BaseUserAgentRuntime` 为测试实现和未来 backend 提供统一 unsupported 行为；
- pi 与非 pi 参考实现共同通过基础与核心行为符合性测试；架构测试禁止 application/domain/ports 反向依赖具体 infrastructure；
- `AgentDataMigration`、完整性/preflight/回滚和 pi ↔ OpenAI-compatible 双向线性 Session 迁移已验证；
- 多数 pi 同名命令通过公开 API 映射。

仍有明确边界：

- `PiAgentBackend` infrastructure 内部直接持有 pi runtime、session、settings 和 model 类型，这是实现适配层职责；
- pi 高级分支树、工具、图片、思考、compaction 和 Extension 私有状态不能无损迁入基础 Backend；
- Provider 配置与凭据不属于 Agent Session 迁移，目标 Backend 必须独立配置；
- 部分未来 Provider 原始异常仍可能安全归入 `backend.unknown`。

因此当前可描述为“Agent Backend 核心可替换性已经由第二实现、共享符合性套件和有界数据迁移闭环验证；增强能力按 capability 降级”。

## 十六、模块实现

- **默认产品实现（pi 1.10.0）**：[pi Agent Backend 实现](../implementations/pi-backend.md)
- **Linux 多进程隔离代理**：[Linux `os-user` 隔离实现](../implementations/os-user-isolation.md)
- **非 pi 参考验证实现**：[OpenAI-compatible 参考实现](../implementations/openai-compatible-backend.md)
