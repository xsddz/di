# Agent Backend 协议

本文定义 DI Core 对底层 Agent 引擎的稳定能力需求。pi 是当前第一个实现，但本协议不以 pi 的类名、TUI 控件或配置文件结构作为抽象边界。

> 状态：v1 草案。`AgentBackend`、用户绑定 `UserAgentRuntime`、组合子 Port、capability、稳定错误和默认 pi 实现均已落地；完整行为符合性套件仍在补充。

## 一、目标与边界

```text
CommandService / ServiceFacade / AdminService
                    │
                    ▼
              AgentBackend
                    │
          ┌─────────┴─────────┐
          ▼                   ▼
    PiAgentBackend       FutureBackend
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

- 管理员运维命令；活动 runtime 的跨用户查询、abort 和 invalidate 由独立 `RuntimeAdministration` Port 表达；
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

`OpenUserRuntimeInput` 至少包含内部 `userId`、用户工作目录、Agent 配置目录和可选 `conversationScope`。Scope 只有 `direct/group/thread` 与 opaque ID，不包含 SDK 对象；Backend 必须校验长度，并使用哈希等安全目录映射，不把原始渠道 ID 直接作为文件名。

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
interface ConversationSession {
  prompt(input: PromptInput, observer?: ConversationObserver): Promise<ConversationResult>;
  abort(): Promise<AbortResult>;
  compact(options?: CompactionOptions): Promise<CompactionResult>;
  snapshot(): SessionSnapshot;
  statistics(): Promise<SessionStatistics>;
}
```

### 4.1 输入

```ts
interface PromptInput {
  text: string;
  images?: Array<{ mimeType: string; data: string }>;
  expandResourceCommands?: boolean;
}
```

- `data` 为受大小约束的 base64；backend 不接收渠道 file_key。
- Core 在调用前完成用户权限、数量、总大小和 MIME 校验。
- `expandResourceCommands` 只允许在 Core 已确认命令真实注册后开启。

### 4.2 进度

```ts
interface ConversationObserver {
  onProgress(event: ConversationProgress): Promise<void>;
}

interface ConversationProgress {
  phase: "generating" | "tool" | "compacting" | "auth";
  text: string; // 截至当前的完整快照
}
```

进度失败不得使最终模型结果失败；最终结果必须覆盖中间快照。

### 4.3 结果

```ts
interface ConversationResult {
  text: string;
  generatedAssistant: boolean;
  aborted: boolean;
  model?: ModelReference;
  context?: ContextUsage;
  effects?: AgentEffect[];
}
```

本地 Extension command 没有生成 assistant message 时，`generatedAssistant=false`。Core 不得复用旧回复或伪造模型元数据。

## 五、Session 协议

必须支持稳定的 DI session 标识和快照：

```ts
interface SessionSnapshot {
  id: string;
  name?: string;
  persisted: boolean;
  model?: ModelReference;
  context?: ContextUsage;
}
```

### 5.1 列表与恢复

- 列表按最近修改时间排序；
- 恢复必须替换当前活动 runtime session；
- 模糊 session ID 匹配由 Core 负责，backend 接收确定 ID；
- backend 需要区分不存在、格式不兼容和工作目录缺失。

### 5.2 分叉与克隆

- `fork(entryId)` 从指定历史用户消息之前创建独立 session；
- `clone()` 从当前叶节点创建独立 session；
- 结果可以携带待编辑文本，不得自动再次提交。

### 5.3 会话树

```ts
interface SessionTreePort {
  listNodes(): Promise<SessionTreeNode[]>;
  getBranchSummaryPolicy(): Promise<{ skipPrompt: boolean }>;
  navigate(entryId: string, options: {
    summarize: boolean;
    customInstructions?: string;
  }): Promise<TreeNavigationResult>;
}
```

`skipPrompt=true` 表示默认不生成摘要并直接导航；自定义摘要指令必须原样传给 backend，不由 Core 自行总结。

### 5.4 导入导出

- 输入输出路径必须由 Core/UserStorage 解析并限制在用户 workspace；
- backend 只接收已授权路径；
- 导入是替换当前活动 session 的危险操作，必须由 Core 先确认；
- 格式属于 capability，不支持时返回明确错误。

## 六、模型与思考协议

### 6.1 模型选择

```ts
interface ModelPort {
  list(): Promise<ModelDescriptor[]>;
  current(): Promise<ModelDescriptor>;
  select(ref: ModelReference, options: { persistDefault: boolean }): Promise<ModelDescriptor>;
}
```

语义：

- `persistDefault=false`：只影响当前 session；
- `persistDefault=true`：同时保存后续新 session 使用的默认模型；
- 选择前必须验证模型存在、在当前 scope 内且认证可用。

### 6.2 思考等级

```ts
interface ThinkingPort {
  get(): Promise<ThinkingState>;
  select(level: string, options: { persistDefault: boolean }): Promise<ThinkingState>;
}
```

必须返回当前模型实际支持的等级，不得展示固定全集。协议区分当前 session、全局默认值和模型级默认值；实现能力不足时必须明确声明。

### 6.3 模型作用域

- runtime scope 变化立即影响当前模型选择/循环；
-持久化必须是显式操作；
- 全部启用等价于清除持久化 scope，而不是保存完整模型列表；
- 解析失败和无匹配必须返回诊断，不得静默发明模型。

## 七、认证协议

```ts
interface AuthenticationPort {
  listMethods(): Promise<AuthenticationMethod[]>;
  listStoredCredentials(): Promise<StoredCredentialSummary[]>;
  login(providerId: string, type: "oauth" | "api_key", interaction: AuthInteraction): Promise<AuthResult>;
  logout(providerId: string): Promise<void>;
}
```

安全要求：

- secret、API Key、manual code 不得进入普通聊天、Agent prompt、session 或普通日志；
- OAuth URL、device code 和非敏感进度可以通过临时请求上下文展示；
- 用户层 `/provider logout` 只删除当前用户存储凭据，不得删除全局共享或环境认证；
- credential、provider definition、当前模型选择是三个独立概念；
- backend 的凭据操作必须串行化并保持原子写入语义。

## 八、安全设置协议

Core 只开放当前服务真实消费的白名单。每项设置必须定义：

- 数据类型与默认值；
- 是否即时影响当前 runtime；
- 是否持久化；
- 变更后是否需要 reload；
- backend 不支持时的行为。

模型、思考、scope 和认证不应重复塞入通用 settings。

## 九、资源命令协议

```ts
interface ResourceCommandPort {
  listCommands(): Promise<ResourceCommandDescriptor[]>;
  hasCommand(name: string): Promise<boolean>;
  execute(invocation: string, observer?: ConversationObserver): Promise<ConversationResult>;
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

实现原始错误保留为 cause，只向用户返回经过脱敏的消息。

## 十二、并发与安全

- 同一用户的普通操作由 Core 串行化；不同用户可以并行；
- abort 可以绕过普通队列并使旧排队请求失效；
- backend 不得跨用户泄漏 runtime、credential、session entry 或工具状态；
- 工具路径和文件外发由独立安全协议约束；Agent Backend 不得自动外发模型生成文件。

## 十三、符合性测试

一个 backend 至少通过：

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

## 十四、当前成熟度

当前代码已经做到：

- 渠道不直接依赖 pi；
- `AgentBackend`、`UserAgentRuntime`、对话/session/模型/认证/设置/资源命令组合子 Port、capability 和稳定 `BackendError` 已落地；
- `CoreService` 与 `CommandService` 只依赖 Port；`PiService` 是位于 infrastructure 的默认 pi 组合根；
- `openUserRuntime()` 返回用户绑定 handle，重复 `dispose()` 安全，释放后操作返回 `runtime.invalidated`；
- 默认 pi 实现集中在 `packages/core/src/infrastructure/pi/agent/`；
- 命令帮助和执行入口会依据 capability 隐藏或拒绝不支持的会话、模型和对话能力；
- `BaseAgentBackend` / `BaseUserAgentRuntime` 为测试实现和未来 backend 提供统一 unsupported 行为；
- 基础符合性测试已覆盖 capability、用户 runtime、unsupported、释放失效和 Backend 注入；架构测试禁止 application/domain/ports 反向依赖 pi；
- 多数 pi 同名命令通过公开 API 映射。

尚未做到：

- `PiAgentBackend` infrastructure 内部仍直接持有 pi runtime、session、settings 和 model 类型，这是实现适配层的预期职责；
- pi 文件格式仍是 pi implementation 的持久化格式，替换 backend 时仍需要迁移器；
- 尚无第二个完整 backend；当前 conformance suite 尚未覆盖真实 session、流式、认证和多用户隔离全集；
- 部分 pi 原始异常尚未全部映射为稳定错误码。

因此当前应描述为“协议驱动核心已经成立，生产级替换验证和数据迁移能力仍未完成”。
