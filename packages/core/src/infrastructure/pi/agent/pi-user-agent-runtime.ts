import type { UserAgentRuntime } from "../../../ports/agent/agent-backend.js";
import type { ConversationScope } from "../../../ports/platform/types.js";
import { backendError } from "../../../ports/agent/backend-error.js";
import type {
  AbortResult, AgentBackendCapabilities, BackendAuthEvent, BackendAuthPrompt, BackendImageInput, ChatProgressMeta, ChatReply,
  CompactResultInfo, DirectShellResult, ExportResultInfo, ForkPointInfo, ForkResultInfo, LoginMethodInfo, ModelInfo, ModelScopeInfo,
  ResourceCommandInfo, SafeSettingKey, SafeSettingsInfo, SavedSessionInfo, SessionStatsInfo, SessionStatusInfo,
  StoredCredentialInfo, ThinkingInfo, ThinkingLevel, TreeNavigateResultInfo, TreePointInfo,
} from "../../../ports/agent/types.js";
import type { PiAgentBackend } from "./pi-agent-backend.js";

/** 将 pi backend 的多用户实现绑定为不可跨用户调用的单用户 runtime。 */
export class PiUserAgentRuntime implements UserAgentRuntime {
  readonly backendId: string;
  readonly capabilities: AgentBackendCapabilities;
  private disposed = false;

  constructor(
    private readonly backend: PiAgentBackend,
    readonly userId: string,
    private readonly runtimeKey: string,
    readonly conversationScope?: ConversationScope,
  ) {
    this.backendId = backend.id;
    this.capabilities = backend.capabilities;
  }

  private active(): void {
    if (this.disposed) throw backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。");
  }

  chat(text: string, onProgress?: (text: string, meta?: ChatProgressMeta) => Promise<void>, images?: BackendImageInput[], expand?: boolean): Promise<ChatReply> { this.active(); return this.backend.chat(this.runtimeKey, text, onProgress, images, expand); }
  executeShell(command: string, excludeFromContext: boolean, onProgress?: (text: string) => Promise<void>): Promise<DirectShellResult> { this.active(); return this.backend.executeShell(this.runtimeKey, command, excludeFromContext, onProgress); }
  abort(): Promise<AbortResult> { this.active(); return this.backend.abort(this.runtimeKey); }
  compact(instructions?: string): Promise<CompactResultInfo> { this.active(); return this.backend.compact(this.runtimeKey, instructions); }
  getThinking(): Promise<ThinkingInfo> { this.active(); return this.backend.getThinking(this.runtimeKey); }
  setThinking(level: ThinkingLevel, persist?: boolean): Promise<ThinkingInfo> { this.active(); return this.backend.setThinking(this.runtimeKey, level, persist); }
  listResourceCommands(): Promise<ResourceCommandInfo[]> { this.active(); return this.backend.listResourceCommands(this.runtimeKey); }
  hasResourceCommand(name: string): Promise<boolean> { this.active(); return this.backend.hasResourceCommand(this.runtimeKey, name); }
  getSafeSettings(): Promise<SafeSettingsInfo> { this.active(); return this.backend.getSafeSettings(this.runtimeKey); }
  setSafeSetting(key: SafeSettingKey, enabled: boolean): Promise<SafeSettingsInfo> { this.active(); return this.backend.setSafeSetting(this.runtimeKey, key, enabled); }
  getModelScope(): Promise<ModelScopeInfo> { this.active(); return this.backend.getModelScope(this.runtimeKey); }
  toggleScopedModel(provider: string, modelId: string): Promise<ModelScopeInfo> { this.active(); return this.backend.toggleScopedModel(this.runtimeKey, provider, modelId); }
  setModelScope(modelRefs: string[], persist: boolean): Promise<ModelScopeInfo> { this.active(); return this.backend.setModelScope(this.runtimeKey, modelRefs, persist); }
  saveModelScope(): Promise<ModelScopeInfo> { this.active(); return this.backend.saveModelScope(this.runtimeKey); }
  resetModelScope(persist: boolean): Promise<ModelScopeInfo> { this.active(); return this.backend.resetModelScope(this.runtimeKey, persist); }
  listModels(): Promise<ModelInfo[]> { this.active(); return this.backend.listModels(this.runtimeKey); }
  switchModel(provider: string, modelId: string, persist?: boolean): Promise<ModelInfo> { this.active(); return this.backend.switchModel(this.runtimeKey, provider, modelId, persist); }
  listLoginMethods(): Promise<LoginMethodInfo[]> { this.active(); return this.backend.listLoginMethods(this.runtimeKey); }
  login(providerId: string, type: "api_key" | "oauth", prompt: (request: BackendAuthPrompt) => Promise<string>, notify: (event: BackendAuthEvent) => Promise<void>): Promise<LoginMethodInfo> { this.active(); return this.backend.login(this.runtimeKey, providerId, type, prompt, notify); }
  listStoredCredentials(): Promise<StoredCredentialInfo[]> { this.active(); return this.backend.listStoredCredentials(this.runtimeKey); }
  logout(providerId: string): Promise<StoredCredentialInfo> { this.active(); return this.backend.logout(this.runtimeKey, providerId); }
  getSessionStats(): Promise<SessionStatsInfo> { this.active(); return this.backend.getSessionStats(this.runtimeKey); }
  listSessions(): Promise<SavedSessionInfo[]> { this.active(); return this.backend.listSessions(this.runtimeKey); }
  getSessionName(): Promise<string | undefined> { this.active(); return this.backend.getSessionName(this.runtimeKey); }
  setSessionName(name: string): Promise<string> { this.active(); return this.backend.setSessionName(this.runtimeKey, name); }
  listForkPoints(): Promise<ForkPointInfo[]> { this.active(); return this.backend.listForkPoints(this.runtimeKey); }
  forkSession(entryId: string): Promise<ForkResultInfo> { this.active(); return this.backend.forkSession(this.runtimeKey, entryId); }
  cloneSession(): Promise<SessionStatusInfo> { this.active(); return this.backend.cloneSession(this.runtimeKey); }
  getBranchSummarySkipPrompt(): Promise<boolean> { this.active(); return this.backend.getBranchSummarySkipPrompt(this.runtimeKey); }
  listTreePoints(): Promise<TreePointInfo[]> { this.active(); return this.backend.listTreePoints(this.runtimeKey); }
  navigateTree(entryId: string, options?: { summarize?: boolean; customInstructions?: string }): Promise<TreeNavigateResultInfo> { this.active(); return this.backend.navigateTree(this.runtimeKey, entryId, options); }
  exportSession(outputPath: string, format: "html" | "jsonl"): Promise<ExportResultInfo> { this.active(); return this.backend.exportSession(this.runtimeKey, outputPath, format); }
  importSession(inputPath: string): Promise<SessionStatusInfo> { this.active(); return this.backend.importSession(this.runtimeKey, inputPath); }
  resumeSession(sessionId: string): Promise<SessionStatusInfo> { this.active(); return this.backend.resumeSession(this.runtimeKey, sessionId); }
  resetSession(): Promise<void> { this.active(); return this.backend.resetSession(this.runtimeKey); }
  reload(): Promise<void> { this.active(); return this.backend.reload(this.runtimeKey); }
  invalidate(): Promise<void> { this.active(); return this.backend.invalidateUserCaches(this.userId); }

  invalidateFromBackend(): void {
    this.disposed = true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.backend.releaseUserRuntime(this.runtimeKey, this);
  }
}
