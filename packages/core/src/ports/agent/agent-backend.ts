import type { ConversationScope } from "../platform/types.js";
import type {
  AbortResult, AgentBackendCapabilities, BackendAuthEvent, BackendAuthPrompt, BackendImageInput, ChatProgressMeta, ChatReply,
  CompactResultInfo, DirectShellResult, ExportResultInfo, ForkPointInfo, ForkResultInfo, LoginMethodInfo, ModelInfo, ModelScopeInfo,
  ResourceCommandInfo, SafeSettingKey, SafeSettingsInfo, SavedSessionInfo, SessionStatsInfo, SessionStatusInfo,
  StoredCredentialInfo, ThinkingInfo, ThinkingLevel, TreeNavigateResultInfo, TreePointInfo,
} from "./types.js";

export interface ConversationPort {
  chat(text: string, onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>, images?: BackendImageInput[], expandPromptTemplates?: boolean): Promise<ChatReply>;
  executeShell(command: string, excludeFromContext: boolean, onProgress?: (text: string) => Promise<void>): Promise<DirectShellResult>;
  abort(): Promise<AbortResult>;
  compact(instructions?: string): Promise<CompactResultInfo>;
}

export interface ModelPort {
  getThinking(): Promise<ThinkingInfo>;
  setThinking(level: ThinkingLevel, persist?: boolean): Promise<ThinkingInfo>;
  getModelScope(): Promise<ModelScopeInfo>;
  toggleScopedModel(provider: string, modelId: string): Promise<ModelScopeInfo>;
  setModelScope?(modelRefs: string[], persist: boolean): Promise<ModelScopeInfo>;
  saveModelScope(): Promise<ModelScopeInfo>;
  resetModelScope(persist: boolean): Promise<ModelScopeInfo>;
  listModels(): Promise<ModelInfo[]>;
  switchModel(provider: string, modelId: string, persist?: boolean): Promise<ModelInfo>;
}

export interface AuthenticationPort {
  listLoginMethods(): Promise<LoginMethodInfo[]>;
  login(providerId: string, type: "api_key" | "oauth", prompt: (request: BackendAuthPrompt) => Promise<string>, notify: (event: BackendAuthEvent) => Promise<void>): Promise<LoginMethodInfo>;
  listStoredCredentials(): Promise<StoredCredentialInfo[]>;
  logout(providerId: string): Promise<StoredCredentialInfo>;
}

export interface SettingsPort {
  getSafeSettings(): Promise<SafeSettingsInfo>;
  setSafeSetting(key: SafeSettingKey, enabled: boolean): Promise<SafeSettingsInfo>;
}

export interface ResourceCommandPort {
  listResourceCommands(): Promise<ResourceCommandInfo[]>;
  hasResourceCommand(name: string): Promise<boolean>;
  reload(): Promise<void>;
}

export interface SessionPort {
  getSessionStats(): Promise<SessionStatsInfo>;
  listSessions(): Promise<SavedSessionInfo[]>;
  getSessionName(): Promise<string | undefined>;
  setSessionName(name: string): Promise<string>;
  listForkPoints(): Promise<ForkPointInfo[]>;
  forkSession(entryId: string): Promise<ForkResultInfo>;
  cloneSession(): Promise<SessionStatusInfo>;
  getBranchSummarySkipPrompt(): Promise<boolean>;
  listTreePoints(): Promise<TreePointInfo[]>;
  navigateTree(entryId: string, options?: { summarize?: boolean; customInstructions?: string }): Promise<TreeNavigateResultInfo>;
  exportSession(outputPath: string, format: "html" | "jsonl"): Promise<ExportResultInfo>;
  importSession(inputPath: string): Promise<SessionStatusInfo>;
  resumeSession(sessionId: string): Promise<SessionStatusInfo>;
  resetSession(): Promise<void>;
}

/** 已绑定单个内部用户的 Agent runtime；组合稳定子 Port，方法不再接收 userId。 */
export interface UserAgentRuntime extends ConversationPort, ModelPort, AuthenticationPort, SettingsPort, ResourceCommandPort, SessionPort {
  readonly userId: string;
  readonly conversationScope?: ConversationScope;
  readonly backendId: string;
  readonly capabilities: AgentBackendCapabilities;

  /** 丢弃底层缓存但保留当前绑定 handle。 */
  invalidate(): Promise<void>;
  /** 永久释放当前 handle；后续操作返回 runtime.invalidated。 */
  dispose(): Promise<void>;
}

export interface OpenUserRuntimeInput {
  userId: string;
  workspaceDir: string;
  agentDir: string;
  /** 省略时保持旧版每用户默认会话范围。 */
  conversationScope?: ConversationScope;
  /** 可选：接入实例级默认模型（"provider/modelId"）；仅在用户尚未持久化有效默认模型时生效。 */
  preferredDefaultModel?: string;
  /** 可选：仅在本次独立任务使用内存 Session，不落盘 JSONL。 */
  ephemeral?: boolean;
  /** 可选：强制开启独立新持久化会话（供 `di ask` 单次任务使用）；省略时聊天 scope 自动续接上次会话。 */
  freshSession?: boolean;
  /** 可选：覆盖本次会话是否启用内置浏览器工具（未设置时沿用全局 browser.enabled）。 */
  browserEnabled?: boolean;
}

/** Core 依赖的稳定 Agent 引擎端口；不暴露 pi SDK 类型。 */
export interface AgentBackend {
  readonly id: string;
  readonly capabilities: AgentBackendCapabilities;
  openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime>;
  shutdown(): Promise<void>;
}
