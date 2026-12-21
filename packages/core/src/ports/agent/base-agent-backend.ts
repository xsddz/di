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

  protected get isDisposed(): boolean {
    return this.disposed;
  }

  protected markDisposed(): void {
    this.disposed = true;
  }

  protected unsupportedError(operation: string): Error {
    if (this.disposed) return backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。");
    return backendError("capability.unsupported", `当前 Agent Backend 不支持：${operation}`);
  }

  protected unsupported(operation: string): never {
    throw this.unsupportedError(operation);
  }

  protected resolveIfActive<T>(value: T): Promise<T> {
    if (this.disposed) return Promise.reject(backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。"));
    return Promise.resolve(value);
  }

  chat(_text: string, _onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>, _images?: BackendImageInput[], _expandPromptTemplates?: boolean): Promise<ChatReply> { return Promise.reject(this.unsupportedError("chat")); }
  executeShell(_command: string, _excludeFromContext: boolean, _onProgress?: (text: string) => Promise<void>): Promise<DirectShellResult> { return Promise.reject(this.unsupportedError("direct shell")); }
  abort(): Promise<AbortResult> { return Promise.reject(this.unsupportedError("abort")); }
  compact(_instructions?: string): Promise<CompactResultInfo> { return Promise.reject(this.unsupportedError("compact")); }
  getThinking(): Promise<ThinkingInfo> { return Promise.reject(this.unsupportedError("thinking")); }
  setThinking(_level: ThinkingLevel, _persist?: boolean): Promise<ThinkingInfo> { return Promise.reject(this.unsupportedError("thinking")); }
  listResourceCommands(): Promise<ResourceCommandInfo[]> { return this.resolveIfActive([]); }
  hasResourceCommand(_name: string): Promise<boolean> { return this.resolveIfActive(false); }
  getSafeSettings(): Promise<SafeSettingsInfo> { return Promise.reject(this.unsupportedError("settings")); }
  setSafeSetting(_key: SafeSettingKey, _enabled: boolean): Promise<SafeSettingsInfo> { return Promise.reject(this.unsupportedError("settings")); }
  getModelScope(): Promise<ModelScopeInfo> { return Promise.reject(this.unsupportedError("model scope")); }
  toggleScopedModel(_provider: string, _modelId: string): Promise<ModelScopeInfo> { return Promise.reject(this.unsupportedError("model scope")); }
  saveModelScope(): Promise<ModelScopeInfo> { return Promise.reject(this.unsupportedError("model scope")); }
  resetModelScope(_persist: boolean): Promise<ModelScopeInfo> { return Promise.reject(this.unsupportedError("model scope")); }
  listModels(): Promise<ModelInfo[]> { return Promise.reject(this.unsupportedError("models")); }
  switchModel(_provider: string, _modelId: string, _persist?: boolean): Promise<ModelInfo> { return Promise.reject(this.unsupportedError("models")); }
  listLoginMethods(): Promise<LoginMethodInfo[]> { return this.resolveIfActive([]); }
  login(_providerId: string, _type: "api_key" | "oauth", _prompt: (request: BackendAuthPrompt) => Promise<string>, _notify: (event: BackendAuthEvent) => Promise<void>): Promise<LoginMethodInfo> { return Promise.reject(this.unsupportedError("authentication")); }
  listStoredCredentials(): Promise<StoredCredentialInfo[]> { return this.resolveIfActive([]); }
  logout(_providerId: string): Promise<StoredCredentialInfo> { return Promise.reject(this.unsupportedError("authentication")); }
  getSessionStats(): Promise<SessionStatsInfo> { return Promise.reject(this.unsupportedError("session statistics")); }
  listSessions(): Promise<SavedSessionInfo[]> { return this.resolveIfActive([]); }
  getSessionName(): Promise<string | undefined> { return this.resolveIfActive(undefined); }
  setSessionName(_name: string): Promise<string> { return Promise.reject(this.unsupportedError("session name")); }
  listForkPoints(): Promise<ForkPointInfo[]> { return this.resolveIfActive([]); }
  forkSession(_entryId: string): Promise<ForkResultInfo> { return Promise.reject(this.unsupportedError("session fork")); }
  cloneSession(): Promise<SessionStatusInfo> { return Promise.reject(this.unsupportedError("session clone")); }
  getBranchSummarySkipPrompt(): Promise<boolean> { return this.resolveIfActive(true); }
  listTreePoints(): Promise<TreePointInfo[]> { return this.resolveIfActive([]); }
  navigateTree(_entryId: string, _options?: { summarize?: boolean; customInstructions?: string }): Promise<TreeNavigateResultInfo> { return Promise.reject(this.unsupportedError("session tree")); }
  exportSession(_outputPath: string, _format: "html" | "jsonl"): Promise<ExportResultInfo> { return Promise.reject(this.unsupportedError("session export")); }
  importSession(_inputPath: string): Promise<SessionStatusInfo> { return Promise.reject(this.unsupportedError("session import")); }
  resumeSession(_sessionId: string): Promise<SessionStatusInfo> { return Promise.reject(this.unsupportedError("session resume")); }
  resetSession(): Promise<void> { return Promise.reject(this.unsupportedError("new session")); }
  reload(): Promise<void> { return Promise.reject(this.unsupportedError("resource reload")); }
  invalidate(): Promise<void> { return this.resolveIfActive(undefined); }
  dispose(): Promise<void> {
    this.disposed = true;
    return Promise.resolve();
  }
}
