/**
 * 兼容导出：核心实现已迁入 backend/pi。
 * 新代码应依赖 AgentBackend 接口，并由 PiAgentBackend 提供当前实现。
 */
export { PiAgentBackend as ChatService, PiAgentBackend } from "../backend/pi/pi-agent-backend.js";
export { extractAssistantText } from "../backend/pi/pi-agent-backend.js";
export type {
  AbortResult,
  BackendAuthEvent,
  BackendAuthPrompt,
  ChatReply,
  CompactResultInfo,
  ContextUsageInfo,
  ExportResultInfo,
  ForkPointInfo,
  ForkResultInfo,
  LoginMethodInfo,
  ModelInfo,
  ModelScopeInfo,
  PiSlashCommandInfo,
  ResourceCommandInfo,
  SafeSettingKey,
  SafeSettingsInfo,
  SavedSessionInfo,
  SessionStatsInfo,
  SessionStatusInfo,
  SessionUsageBreakdownInfo,
  StoredCredentialInfo,
  ThinkingInfo,
  ThinkingLevel,
  TreeNavigateResultInfo,
  TreePointInfo,
} from "../backend/types.js";
