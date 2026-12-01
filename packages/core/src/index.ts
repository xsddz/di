export type {
  AgentBackend,
  AuthenticationPort,
  ConversationPort,
  ModelPort,
  OpenUserRuntimeInput,
  ResourceCommandPort,
  SessionPort,
  SettingsPort,
  UserAgentRuntime,
} from "./ports/agent/agent-backend.js";
export { BaseAgentBackend, BaseUserAgentRuntime } from "./ports/agent/base-agent-backend.js";
export { BackendError, backendError, type BackendErrorCode } from "./ports/agent/backend-error.js";
export { migrationDigest, sealMigrationBundle, verifyMigrationBundle } from "./domain/migration/migration-integrity.js";
export type {
  AgentDataMigration,
  AgentMigrationBundle,
  AgentMigrationImportResult,
  AgentMigrationPreflight,
  MigratedMessage,
  MigratedSession,
} from "./ports/agent/migration.js";
export { validateMigrationBundleShape } from "./ports/agent/migration.js";
export {
  runBasicBackendConformance,
  runCoreBackendConformance,
  type BackendConformanceResult,
  type CoreBackendConformanceFixture,
} from "./ports/agent/conformance.js";
export { PiAgentBackend } from "./infrastructure/pi/agent/pi-agent-backend.js";
export {
  OpenAICompatibleAgentBackend,
  type OpenAICompatibleAgentBackendOptions,
  type OpenAICompatibleModel,
} from "./infrastructure/openai-compatible/openai-compatible-agent-backend.js";
export type {
  AgentBackendCapabilities,
  BackendAuthEvent,
  BackendAuthPrompt,
  BackendImageInput,
  ResourceCommandInfo,
} from "./ports/agent/types.js";

export type {
  PlatformAdapter,
  PlatformCapabilities,
  ChannelInstanceProfile,
  ConversationScope,
  PlatformMessageHandler,
  PlatformRequestContext,
  SecretInputRequest,
  RequestInputOption,
  RequestInputRequest,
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
} from "./ports/platform/types.js";
export { IdentityService, type UserRecord, type IdentityRecord } from "./domain/identity/identity-service.js";
export type { ActiveRuntimeInfo, RuntimeAbortInfo, RuntimeAdministration } from "./ports/administration/runtime-administration.js";
export type {
  GlobalCredentialSummary,
  GlobalCustomProviderInput,
  GlobalModelCatalog,
  GlobalModelDefinitionInput,
  GlobalModelStatus,
  GlobalProviderSummary,
  KnownProviderSummary,
  SetGlobalApiKeyResult,
} from "./ports/administration/model-catalog.js";
export { UserSpace } from "./domain/userspace/user-space.js";
export { PiConfigService, parseProviderProtocol } from "./infrastructure/pi/config/pi-config-service.js";
export { PiCredentialStore } from "./infrastructure/pi/config/pi-credential-store.js";
export {
  FileDeliveryService,
  type FileDeliveryProposal,
} from "./domain/delivery/file-delivery-service.js";
export { PiProviderManagement } from "./infrastructure/pi/provider/pi-provider-service.js";
export type {
  ProviderDraft,
  ProviderInfo,
  ProviderManagement,
  ProviderManagementCapabilities,
  ProviderProtocol,
  ProviderProtocolChoice,
  UserModelDefinition,
  UserProviderConfig,
} from "./ports/provider/provider-management.js";
export { extractAssistantText } from "./infrastructure/pi/agent/pi-agent-backend.js";
export type {
  ChatReply,
  ContextUsageInfo,
  DirectShellResult,
  LoginMethodInfo,
  ModelInfo,
  ModelScopeInfo,
  PiSlashCommandInfo,
  SafeSettingKey,
  SafeSettingsInfo,
  SessionStatusInfo,
  SessionUsageBreakdownInfo,
  StoredCredentialInfo,
} from "./ports/agent/types.js";
export { requestAuthenticationInput } from "./application/auth-input.js";
export { CommandService, type CommandContext, type CommandResult } from "./application/command-service.js";
export { AdminService } from "./application/admin-service.js";
export { CoreService, type CoreServiceOptions } from "./application/service.js";
export { PiService, type PiServiceOptions } from "./infrastructure/pi/pi-service.js";
