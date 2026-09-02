import type {
  AbortResult, AgentBackendCapabilities, BackendAuthEvent, BackendAuthPrompt, BackendImageInput, ChatReply,
  CompactResultInfo, ExportResultInfo, ForkPointInfo, ForkResultInfo, LoginMethodInfo, ModelInfo, ModelScopeInfo,
  ResourceCommandInfo, SafeSettingKey, SafeSettingsInfo, SavedSessionInfo, SessionStatsInfo, SessionStatusInfo,
  StoredCredentialInfo, ThinkingInfo, ThinkingLevel, TreeNavigateResultInfo, TreePointInfo,
} from "./types.js";

/** 已绑定单个内部用户的 Agent runtime；方法不再接收 userId，避免调用方串用户。 */
export interface UserAgentRuntime {
  readonly userId: string;
  readonly backendId: string;
  readonly capabilities: AgentBackendCapabilities;

  chat(text: string, onProgress?: (text: string) => Promise<void>, images?: BackendImageInput[], expandPromptTemplates?: boolean): Promise<ChatReply>;
  abort(): Promise<AbortResult>;
  compact(instructions?: string): Promise<CompactResultInfo>;
  getThinking(): Promise<ThinkingInfo>;
  setThinking(level: ThinkingLevel, persist?: boolean): Promise<ThinkingInfo>;
  listResourceCommands(): Promise<ResourceCommandInfo[]>;
  hasResourceCommand(name: string): Promise<boolean>;
  getSafeSettings(): Promise<SafeSettingsInfo>;
  setSafeSetting(key: SafeSettingKey, enabled: boolean): Promise<SafeSettingsInfo>;
  getModelScope(): Promise<ModelScopeInfo>;
  toggleScopedModel(provider: string, modelId: string): Promise<ModelScopeInfo>;
  saveModelScope(): Promise<ModelScopeInfo>;
  resetModelScope(persist: boolean): Promise<ModelScopeInfo>;
  listModels(): Promise<ModelInfo[]>;
  switchModel(provider: string, modelId: string, persist?: boolean): Promise<ModelInfo>;
  listLoginMethods(): Promise<LoginMethodInfo[]>;
  login(providerId: string, type: "api_key" | "oauth", prompt: (request: BackendAuthPrompt) => Promise<string>, notify: (event: BackendAuthEvent) => Promise<void>): Promise<LoginMethodInfo>;
  listStoredCredentials(): Promise<StoredCredentialInfo[]>;
  logout(providerId: string): Promise<StoredCredentialInfo>;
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
  reload(): Promise<void>;
  invalidate(): Promise<void>;
  dispose(): Promise<void>;
}

export interface OpenUserRuntimeInput {
  userId: string;
  workspaceDir: string;
  agentDir: string;
}

/** Core 依赖的稳定 Agent 引擎端口；不暴露 pi SDK 类型。 */
export interface AgentBackend {
  readonly id: string;
  readonly capabilities: AgentBackendCapabilities;
  openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime>;
  shutdown(): Promise<void>;
}
