# 管理与运维协议（Administration Ports）

本文定义 `AdminService` 依赖的两套稳定管理契约：**全局模型目录（`GlobalModelCatalog`）**与 **Runtime 运维控制面（`RuntimeAdministration`）**。它们独立于用户侧 `UserAgentRuntime` 与 `ProviderManagement`，不暴露任何底层引擎实例或配置文件格式。

代码真源：

- `packages/core/src/ports/administration/model-catalog.ts`
- `packages/core/src/ports/administration/runtime-administration.ts`

---

## 一、全局模型目录协议（`GlobalModelCatalog`）

供管理员管理服务级共享模型、自定义中转、内置供应商覆盖、默认模型与全局凭据。

### 1.1 接口定义

```ts
interface GlobalModelCatalog {
  listGlobalModels(): Promise<Array<{ provider: string; models: string[] }>>;
  getGlobalModelStatus?(): Promise<GlobalModelStatus>;
  listKnownProviders?(): Promise<KnownProviderSummary[]>;
  setGlobalDefaultModel?(modelRef: string | null): Promise<{
    defaultModel?: string;
    authenticated: boolean;
  }>;
  setGlobalCustomProvider?(input: GlobalCustomProviderInput): Promise<GlobalProviderSummary>;
  setGlobalBuiltInOverride?(providerId: string, baseUrl: string): Promise<GlobalProviderSummary>;
  removeGlobalProvider?(providerId: string): Promise<{
    removed: boolean;
    referencedByDefault: boolean;
  }>;
  addGlobalProviderModel?(providerId: string, model: GlobalModelDefinitionInput): Promise<GlobalProviderSummary>;
  removeGlobalProviderModel?(providerId: string, modelId: string): Promise<GlobalProviderSummary>;
  discoverModels?(input: {
    baseUrl: string;
    protocol: ProviderProtocol;
    providerId?: string;
    allowPrivate?: boolean;
  }): Promise<Array<{ id: string; name?: string }>>;
  listGlobalCredentials?(): Promise<GlobalCredentialSummary[]>;
  setGlobalApiKey?(providerId: string, apiKey: string): Promise<SetGlobalApiKeyResult>;
  removeGlobalCredential?(providerId: string): Promise<boolean>;
}
```

### 1.2 语义与安全约束

- **可选能力降级**：除 `listGlobalModels()` 外均为可选方法；当实现未提供对应方法时，`AdminService` 必须返回明确的不支持错误，不得向下转型。
- **凭据最小暴露**：`listGlobalCredentials()` 仅返回 `{ providerId, type }` 元数据，严禁返回明文 API Key、OAuth token 或环境变量值；写入全局 API Key 仅限受信任本地 CLI，禁止通过远程聊天命令传明文密钥。
- **协议值统一**：`protocol` 复用 [Provider Management 协议](./provider-management.md) 的稳定枚举（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`），不向管理员暴露底层引擎内部字段。
- **自动发现网络边界**：`discoverModels()` 默认禁止访问私网/回环地址和跟随重定向；仅在管理员显式传 `allowPrivate: true` 时允许探测本地网关（如本机 Ollama / vLLM），且响应体必须有大小上限。
- **热感知与原子写入**：全局配置与凭据文件变更必须原子落盘（`0600` 权限用于凭据），运行中服务应能基于文件指纹在下一次请求自动刷新，无需强停服务。

---

## 二、Runtime 运维控制面（`RuntimeAdministration`）

供管理员跨用户观测与控制活动 Agent runtime（不暴露底层 `AgentSessionRuntime`、队列 Promise 或进程句柄）。

### 2.1 接口定义

```ts
interface ActiveRuntimeInfo {
  userId: string;
  conversationScope?: { kind: "direct" | "group" | "thread"; key: string };
  activeOperation?: "chat" | "compact" | "shell" | "tree_summary" | "login";
  queued: boolean;
  queuedRequests: number;
  cached: boolean;
  lastAccess?: number;
}

interface RuntimeAbortInfo {
  userId: string;
  aborted: boolean;
  clearedQueuedRequests: boolean;
}

interface RuntimeAdministration {
  listActiveRuntimes(): Promise<ActiveRuntimeInfo[]>;
  abortUser(userId: string): Promise<RuntimeAbortInfo>;
  invalidateUser(userId: string): Promise<boolean>;
}
```

### 2.2 语义与安全约束

- **非敏感可观测性**：`listActiveRuntimes()` 仅返回内部 `userId`、Scope 摘要、当前操作类型、排队与缓存状态、最近访问时间；不得返回 prompt 内容、凭据或原始渠道 ID。
- **用户级覆盖**：`abortUser(userId)` 必须立即中止该用户**全部 Scope** 的在途操作（生成、压缩、Shell、分支摘要、登录），并使尚未开始的排队请求失效。
- **彻底失效**：`invalidateUser(userId)` 必须使已发放的 runtime handle 失效并释放底层缓存（在多进程隔离模式下同步回收或重置对应 Worker），后续请求按最新配置重建。
- **生命周期联动**：禁用用户、解绑身份或合并用户时，`AdminService` 先持久化身份变更，再按顺序执行 `abortUser()` → `invalidateUser()`，确保在途任务与凭据访问立即终止。
- **不支持处理**：Backend 未实现本端口时，`AdminService` 明确返回不支持，不得按 Backend ID 写特例。

---

## 三、模块实现

- **单进程 pi 实现**：[pi Agent Backend 实现](../implementations/pi-backend.md)（`PiConfigService` 实现 `GlobalModelCatalog`，`PiAgentBackend` 实现 `RuntimeAdministration`）
- **Linux 多进程隔离实现**：[Linux `os-user` 隔离实现](../implementations/os-user-isolation.md)（控制面 `PiConfigService` + `OsUserAgentBackend` 跨 Worker 聚合实现 `RuntimeAdministration`）
- **消费者**：[@di/core 核心编排实现](../implementations/core.md)（`AdminService`）
