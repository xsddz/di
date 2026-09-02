export type { AgentBackend, OpenUserRuntimeInput, UserAgentRuntime } from "./backend/agent-backend.js";
export { BaseAgentBackend, BaseUserAgentRuntime } from "./backend/base-agent-backend.js";
export { BackendError, backendError, type BackendErrorCode } from "./backend/backend-error.js";
export { runBasicBackendConformance, type BackendConformanceResult } from "./backend/conformance.js";
export { PiAgentBackend } from "./backend/pi/pi-agent-backend.js";
export type {
  AgentBackendCapabilities,
  BackendAuthEvent,
  BackendAuthPrompt,
  BackendImageInput,
  ResourceCommandInfo,
} from "./backend/types.js";

export type {
  PlatformAdapter,
  PlatformCapabilities,
  PlatformMessageHandler,
  PlatformRequestContext,
  SecretInputRequest,
  OutgoingProgress,
  OutgoingAttachment,
  IncomingMessage,
  IncomingTextMessage,
  IncomingAttachmentMessage,
  IncomingAttachment,
  IncomingInteraction,
  OutgoingMessage,
  MessageStatus,
  MessageStatusField,
  MessageStatusState,
  MessageInteraction,
  PickerInteraction,
  ConfirmationInteraction,
  PickerOption,
} from "./adapter/types.js";
export { IdentityService, type UserRecord, type IdentityRecord } from "./identity/identity-service.js";
export { UserSpace } from "./userspace/user-space.js";
export { ConfigService } from "./config/config-service.js";
export { ChainedCredentialStore } from "./config/credential-store.js";
export {
  FileDeliveryService,
  type FileDeliveryProposal,
} from "./delivery/file-delivery-service.js";
export {
  ProviderService,
  type ProviderInfo,
  type ProviderDraft,
  type ProviderProtocolChoice,
  type UserProviderConfig,
  type UserModelDefinition,
} from "./provider/provider-service.js";
export {
  ChatService,
  extractAssistantText,
  type ChatReply,
  type ContextUsageInfo,
  type ModelInfo,
  type StoredCredentialInfo,
  type LoginMethodInfo,
  type ModelScopeInfo,
  type PiSlashCommandInfo,
  type SafeSettingKey,
  type SafeSettingsInfo,
  type SessionUsageBreakdownInfo,
  type SessionStatusInfo,
} from "./chat/chat-service.js";
export { CommandService, type CommandContext, type CommandResult } from "./command/command-service.js";
export { AdminService } from "./admin/admin-service.js";
export { PiService, type PiServiceOptions } from "./service.js";
