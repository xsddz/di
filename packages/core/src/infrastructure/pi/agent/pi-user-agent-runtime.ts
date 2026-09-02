import type { UserAgentRuntime } from "../../../ports/agent/agent-backend.js";
import { backendError } from "../../../ports/agent/backend-error.js";
import type {
  AbortResult, AgentBackendCapabilities, BackendAuthEvent, BackendAuthPrompt, BackendImageInput, ChatReply,
  CompactResultInfo, ExportResultInfo, ForkPointInfo, ForkResultInfo, LoginMethodInfo, ModelInfo, ModelScopeInfo,
  ResourceCommandInfo, SafeSettingKey, SafeSettingsInfo, SavedSessionInfo, SessionStatsInfo, SessionStatusInfo,
  StoredCredentialInfo, ThinkingInfo, ThinkingLevel, TreeNavigateResultInfo, TreePointInfo,
} from "../../../ports/agent/types.js";
import type { PiAgentBackend } from "./pi-agent-backend.js";

/** 将 pi backend 的多用户实现绑定为不可跨用户调用的单用户 runtime。 */
export class PiUserAgentRuntime implements UserAgentRuntime {
  readonly backendId: string;
  readonly capabilities: AgentBackendCapabilities;
  private disposed = false;

  constructor(private readonly backend: PiAgentBackend, readonly userId: string) {
    this.backendId = backend.id;
    this.capabilities = backend.capabilities;
  }

  private active(): void {
    if (this.disposed) throw backendError("runtime.invalidated", "当前用户 Agent runtime 已释放。");
  }

  chat(text: string, onProgress?: (text: string) => Promise<void>, images?: BackendImageInput[], expand?: boolean): Promise<ChatReply> { this.active(); return this.backend.chat(this.userId, text, onProgress, images, expand); }
  abort(): Promise<AbortResult> { this.active(); return this.backend.abort(this.userId); }
  compact(instructions?: string): Promise<CompactResultInfo> { this.active(); return this.backend.compact(this.userId, instructions); }
  getThinking(): Promise<ThinkingInfo> { this.active(); return this.backend.getThinking(this.userId); }
  setThinking(level: ThinkingLevel, persist?: boolean): Promise<ThinkingInfo> { this.active(); return this.backend.setThinking(this.userId, level, persist); }
  listResourceCommands(): Promise<ResourceCommandInfo[]> { this.active(); return this.backend.listResourceCommands(this.userId); }
  hasResourceCommand(name: string): Promise<boolean> { this.active(); return this.backend.hasResourceCommand(this.userId, name); }
  getSafeSettings(): Promise<SafeSettingsInfo> { this.active(); return this.backend.getSafeSettings(this.userId); }
  setSafeSetting(key: SafeSettingKey, enabled: boolean): Promise<SafeSettingsInfo> { this.active(); return this.backend.setSafeSetting(this.userId, key, enabled); }
  getModelScope(): Promise<ModelScopeInfo> { this.active(); return this.backend.getModelScope(this.userId); }
  toggleScopedModel(provider: string, modelId: string): Promise<ModelScopeInfo> { this.active(); return this.backend.toggleScopedModel(this.userId, provider, modelId); }
  saveModelScope(): Promise<ModelScopeInfo> { this.active(); return this.backend.saveModelScope(this.userId); }
  resetModelScope(persist: boolean): Promise<ModelScopeInfo> { this.active(); return this.backend.resetModelScope(this.userId, persist); }
  listModels(): Promise<ModelInfo[]> { this.active(); return this.backend.listModels(this.userId); }
  switchModel(provider: string, modelId: string, persist?: boolean): Promise<ModelInfo> { this.active(); return this.backend.switchModel(this.userId, provider, modelId, persist); }
  listLoginMethods(): Promise<LoginMethodInfo[]> { this.active(); return this.backend.listLoginMethods(this.userId); }
  login(providerId: string, type: "api_key" | "oauth", prompt: (request: BackendAuthPrompt) => Promise<string>, notify: (event: BackendAuthEvent) => Promise<void>): Promise<LoginMethodInfo> { this.active(); return this.backend.login(this.userId, providerId, type, prompt, notify); }
  listStoredCredentials(): Promise<StoredCredentialInfo[]> { this.active(); return this.backend.listStoredCredentials(this.userId); }
  logout(providerId: string): Promise<StoredCredentialInfo> { this.active(); return this.backend.logout(this.userId, providerId); }
  getSessionStats(): Promise<SessionStatsInfo> { this.active(); return this.backend.getSessionStats(this.userId); }
  listSessions(): Promise<SavedSessionInfo[]> { this.active(); return this.backend.listSessions(this.userId); }
  getSessionName(): Promise<string | undefined> { this.active(); return this.backend.getSessionName(this.userId); }
  setSessionName(name: string): Promise<string> { this.active(); return this.backend.setSessionName(this.userId, name); }
  listForkPoints(): Promise<ForkPointInfo[]> { this.active(); return this.backend.listForkPoints(this.userId); }
  forkSession(entryId: string): Promise<ForkResultInfo> { this.active(); return this.backend.forkSession(this.userId, entryId); }
  cloneSession(): Promise<SessionStatusInfo> { this.active(); return this.backend.cloneSession(this.userId); }
  getBranchSummarySkipPrompt(): Promise<boolean> { this.active(); return this.backend.getBranchSummarySkipPrompt(this.userId); }
  listTreePoints(): Promise<TreePointInfo[]> { this.active(); return this.backend.listTreePoints(this.userId); }
  navigateTree(entryId: string, options?: { summarize?: boolean; customInstructions?: string }): Promise<TreeNavigateResultInfo> { this.active(); return this.backend.navigateTree(this.userId, entryId, options); }
  exportSession(outputPath: string, format: "html" | "jsonl"): Promise<ExportResultInfo> { this.active(); return this.backend.exportSession(this.userId, outputPath, format); }
  importSession(inputPath: string): Promise<SessionStatusInfo> { this.active(); return this.backend.importSession(this.userId, inputPath); }
  resumeSession(sessionId: string): Promise<SessionStatusInfo> { this.active(); return this.backend.resumeSession(this.userId, sessionId); }
  resetSession(): Promise<void> { this.active(); return this.backend.resetSession(this.userId); }
  reload(): Promise<void> { this.active(); return this.backend.reload(this.userId); }
  invalidate(): Promise<void> { this.active(); return this.backend.invalidate(this.userId); }

  invalidateFromBackend(): void {
    this.disposed = true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.backend.releaseUserRuntime(this.userId, this);
  }
}
