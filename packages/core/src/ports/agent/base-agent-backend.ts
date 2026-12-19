import type { AgentBackend, OpenUserRuntimeInput, UserAgentRuntime } from "./agent-backend.js";
import type { ConversationScope } from "../platform/types.js";
import { backendError } from "./backend-error.js";
import type {
  AbortResult, AgentBackendCapabilities, BackendAuthEvent, BackendAuthPrompt, BackendImageInput, ChatProgressMeta, ChatReply,
  CompactResultInfo, DirectShellResult, ExportResultInfo, ForkPointInfo, ForkResultInfo, LoginMethodInfo, ModelInfo, ModelScopeInfo,
  ResourceCommandInfo, SafeSettingKey, SafeSettingsInfo, SavedSessionInfo, SessionStatsInfo, SessionStatusInfo,
  StoredCredentialInfo, ThinkingInfo, ThinkingLevel, TreeNavigateResultInfo, TreePointInfo,
} from "./types.js";

/** 供测试和后续 Backend 实现继承；未覆盖能力统一返回稳定 unsupported 错误。 */
export abstract class BaseAgentBackend implements AgentBackend {
  abstract readonly id: string;
  abstract readonly capabilities: AgentBackendCapabilities;

  async openUserRuntime(input: OpenUserRuntimeInput): Promise<UserAgentRuntime> {
    return new BaseUserAgentRuntime(input.userId, this.id, this.capabilities, input.conversationScope);
  }

  shutdown(): Promise<void> { return Promise.resolve(); }
}

export class BaseUserAgentRuntime implements UserAgentRuntime {
  private disposed = false;

  constructor(
    readonly userId: string,
    readonly backendId: string,
    readonly capabilities: AgentBackendCapabilities,
    readonly conversationScope?: ConversationScope,
  ) {}

  protected unsupported(operation: string): never {
    if (this.disposed) throw backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。");
    throw backendError("capability.unsupported", `当前 Agent Backend 不支持：${operation}`);
  }

  chat(_text: string, _onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>, _images?: BackendImageInput[], _expandPromptTemplates?: boolean): Promise<ChatReply> { return Promise.reject(this.unsupported("chat")); }
  executeShell(_command: string, _excludeFromContext: boolean, _onProgress?: (text: string) => Promise<void>): Promise<DirectShellResult> { return Promise.reject(this.unsupported("direct shell")); }
  abort(): Promise<AbortResult> { return Promise.reject(this.unsupported("abort")); }
  compact(_instructions?: string): Promise<CompactResultInfo> { return Promise.reject(this.unsupported("compact")); }
  getThinking(): Promise<ThinkingInfo> { return Promise.reject(this.unsupported("thinking")); }
  setThinking(_level: ThinkingLevel, _persist?: boolean): Promise<ThinkingInfo> { return Promise.reject(this.unsupported("thinking")); }
  listResourceCommands(): Promise<ResourceCommandInfo[]> { return Promise.resolve([]); }
  hasResourceCommand(_name: string): Promise<boolean> { return Promise.resolve(false); }
  getSafeSettings(): Promise<SafeSettingsInfo> { return Promise.reject(this.unsupported("settings")); }
  setSafeSetting(_key: SafeSettingKey, _enabled: boolean): Promise<SafeSettingsInfo> { return Promise.reject(this.unsupported("settings")); }
  getModelScope(): Promise<ModelScopeInfo> { return Promise.reject(this.unsupported("model scope")); }
  toggleScopedModel(_provider: string, _modelId: string): Promise<ModelScopeInfo> { return Promise.reject(this.unsupported("model scope")); }
  saveModelScope(): Promise<ModelScopeInfo> { return Promise.reject(this.unsupported("model scope")); }
  resetModelScope(_persist: boolean): Promise<ModelScopeInfo> { return Promise.reject(this.unsupported("model scope")); }
  listModels(): Promise<ModelInfo[]> { return Promise.reject(this.unsupported("models")); }
  switchModel(_provider: string, _modelId: string, _persist?: boolean): Promise<ModelInfo> { return Promise.reject(this.unsupported("models")); }
  listLoginMethods(): Promise<LoginMethodInfo[]> { return Promise.resolve([]); }
  login(_providerId: string, _type: "api_key" | "oauth", _prompt: (request: BackendAuthPrompt) => Promise<string>, _notify: (event: BackendAuthEvent) => Promise<void>): Promise<LoginMethodInfo> { return Promise.reject(this.unsupported("authentication")); }
  listStoredCredentials(): Promise<StoredCredentialInfo[]> { return Promise.resolve([]); }
  logout(_providerId: string): Promise<StoredCredentialInfo> { return Promise.reject(this.unsupported("authentication")); }
  getSessionStats(): Promise<SessionStatsInfo> { return Promise.reject(this.unsupported("session statistics")); }
  listSessions(): Promise<SavedSessionInfo[]> { return Promise.resolve([]); }
  getSessionName(): Promise<string | undefined> { return Promise.resolve(undefined); }
  setSessionName(_name: string): Promise<string> { return Promise.reject(this.unsupported("session name")); }
  listForkPoints(): Promise<ForkPointInfo[]> { return Promise.resolve([]); }
  forkSession(_entryId: string): Promise<ForkResultInfo> { return Promise.reject(this.unsupported("session fork")); }
  cloneSession(): Promise<SessionStatusInfo> { return Promise.reject(this.unsupported("session clone")); }
  getBranchSummarySkipPrompt(): Promise<boolean> { return Promise.resolve(true); }
  listTreePoints(): Promise<TreePointInfo[]> { return Promise.resolve([]); }
  navigateTree(_entryId: string, _options?: { summarize?: boolean; customInstructions?: string }): Promise<TreeNavigateResultInfo> { return Promise.reject(this.unsupported("session tree")); }
  exportSession(_outputPath: string, _format: "html" | "jsonl"): Promise<ExportResultInfo> { return Promise.reject(this.unsupported("session export")); }
  importSession(_inputPath: string): Promise<SessionStatusInfo> { return Promise.reject(this.unsupported("session import")); }
  resumeSession(_sessionId: string): Promise<SessionStatusInfo> { return Promise.reject(this.unsupported("session resume")); }
  resetSession(): Promise<void> { return Promise.reject(this.unsupported("new session")); }
  reload(): Promise<void> { return Promise.reject(this.unsupported("resource reload")); }
  invalidate(): Promise<void> { return Promise.resolve(); }
  dispose(): Promise<void> {
    this.disposed = true;
    return Promise.resolve();
  }
}
