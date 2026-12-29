export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentBackendCapabilities {
  sessions: {
    persistent: boolean;
    newSession: boolean;
    naming: boolean;
    statistics: boolean;
    resume: boolean;
    tree: boolean;
    fork: boolean;
    import: boolean;
    export: ReadonlyArray<"html" | "jsonl">;
  };
  conversation: {
    streaming: boolean;
    abort: boolean;
    compaction: boolean;
    images: boolean;
    directShell: boolean;
    browser?: boolean;
  };
  models: {
    selection: boolean;
    persistentDefault: boolean;
    thinking: boolean;
    scopedModels: boolean;
  };
  authentication: ReadonlyArray<"oauth" | "device_code" | "api_key" | "ambient">;
  settings: boolean;
  resources: {
    promptTemplates: boolean;
    skills: boolean;
    extensionCommands: boolean;
    reload: boolean;
  };
}

export interface BackendImageInput {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
  current: boolean;
}

export interface StoredCredentialInfo {
  providerId: string;
  providerName: string;
  type: "api_key" | "oauth";
}

export interface LoginMethodInfo {
  providerId: string;
  providerName: string;
  type: "api_key" | "oauth";
  configured: boolean;
  interactive: boolean;
}

export type BackendAuthPrompt =
  | { type: "text"; message: string; placeholder?: string; signal?: AbortSignal }
  | { type: "secret"; message: string; placeholder?: string; signal?: AbortSignal }
  | { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[]; signal?: AbortSignal }
  | { type: "manual_code"; message: string; placeholder?: string; signal?: AbortSignal };

export type BackendAuthEvent =
  | { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }
  | { type: "progress"; message: string };

export interface ModelScopeInfo {
  models: Array<ModelInfo & { enabled: boolean }>;
  allEnabled: boolean;
  configuredPatterns?: string[];
  diagnostics: string[];
}

export type SafeSettingKey = "autoCompact" | "autoRetry" | "blockImages" | "enableSkillCommands";

export interface SafeSettingsInfo {
  autoCompact: boolean;
  autoRetry: boolean;
  blockImages: boolean;
  enableSkillCommands: boolean;
}

export interface ResourceCommandInfo {
  name: string;
  description?: string;
  kind: "prompt" | "skill" | "extension";
}

/** @deprecated 使用 ResourceCommandInfo。 */
export type PiSlashCommandInfo = ResourceCommandInfo;

export interface FileDeliveryProposalInfo {
  token: string;
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  expiresAt: number;
}

export interface DirectShellResult {
  command: string;
  output: string;
  exitCode?: number;
  cancelled: boolean;
  truncated: boolean;
  excludeFromContext: boolean;
}

/** 对话流式推进时的阶段元信息（思考 / 工具调用 / 正文输出）。 */
export interface ChatProgressMeta {
  stage?: "thinking" | "tool" | "responding";
  label?: string;
  detail?: string;
}

export interface ChatReply {
  text: string;
  aborted: boolean;
  generatedAssistant: boolean;
  model: { provider: string; id: string };
  context: ContextUsageInfo | undefined;
  fileDelivery?: FileDeliveryProposalInfo;
}

export interface SessionStatusInfo {
  id: string;
  file?: string;
  name?: string;
  model: ModelInfo;
  context: ContextUsageInfo | undefined;
}

export interface SessionUsageBreakdownInfo {
  key: string;
  cost: number;
  tokens: number;
}

export interface SessionStatsInfo {
  sessionFile: string | undefined;
  sessionId: string;
  sessionName?: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: ContextUsageInfo;
  usageBreakdown?: SessionUsageBreakdownInfo[];
  cacheWaste?: { missedTokens: number; missedCost: number; missCount: number };
}

export interface SavedSessionInfo {
  id: string;
  path: string;
  name?: string;
  firstMessage: string;
  messageCount: number;
  created: Date;
  modified: Date;
  current: boolean;
}

export interface AbortResult {
  aborted: boolean;
  clearedQueuedRequests: boolean;
}

export interface ForkPointInfo { entryId: string; text: string }
export interface ForkResultInfo extends SessionStatusInfo { selectedText?: string }
export interface TreePointInfo { entryId: string; depth: number; current: boolean; label: string }
export interface TreeNavigateResultInfo extends SessionStatusInfo { editorText?: string }
export interface ExportResultInfo { path: string; relativePath: string; format: "html" | "jsonl" }
export interface ThinkingInfo { current: ThinkingLevel; available: ThinkingLevel[]; supported: boolean; model: ModelInfo }
export interface CompactResultInfo { tokensBefore: number; estimatedTokensAfter?: number; context: ContextUsageInfo | undefined; model: ModelInfo }
