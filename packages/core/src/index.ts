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
  MultiPickerInteraction,
  ConfirmationInteraction,
  ActionsInteraction,
  TogglesInteraction,
  ToggleOption,
  ItemListInteraction,
  ItemListEntry,
  ActionButton,
  ActionConfirm,
  PickerOption,
} from "./ports/platform/types.js";
export { IdentityService, type UserRecord, type IdentityRecord, type OsUserBinding } from "./domain/identity/identity-service.js";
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
export {
  UserSpace,
  type ListWorkspaceFilesOptions,
  type TemplateFilePayload,
  type UserSpaceDriver,
  type UserSpaceOptions,
  type WorkspaceFileContent,
  type WorkspaceFileEntry,
} from "./domain/userspace/user-space.js";
export {
  LinuxUserProvisioner,
  deriveLinuxUsername,
  parsePasswdLine,
  type LinuxIsolationSettings,
  type LinuxUserProvisionerOptions,
} from "./infrastructure/isolation/linux-user-provisioner.js";
export {
  PiConfigService,
  parseProviderProtocol,
  type PiConfigServiceOptions,
  type VirtualGlobalConfig,
} from "./infrastructure/pi/config/pi-config-service.js";
export { GlobalProviderProxy } from "./infrastructure/pi/config/global-provider-proxy.js";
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
export { extractAssistantText, treeEntryLabel } from "./infrastructure/pi/agent/pi-agent-backend.js";
export type {
  AbortResult,
  ChatProgressMeta,
  ChatReply,
  CompactResultInfo,
  ContextUsageInfo,
  DirectShellResult,
  ExportResultInfo,
  ForkPointInfo,
  ForkResultInfo,
  LoginMethodInfo,
  ModelInfo,
  ModelScopeInfo,
  PiSlashCommandInfo,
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
} from "./ports/agent/types.js";
export { requestAuthenticationInput } from "./application/auth-input.js";
export { CommandService, type CommandContext, type CommandResult } from "./application/command-service.js";
export { AdminService } from "./application/admin-service.js";
export { CoreService, type CoreServiceOptions, type DirectAskInput } from "./application/service.js";
export {
  PiService,
  type PiServiceOptions,
  type PiServiceOsUserIsolationOptions,
} from "./infrastructure/pi/pi-service.js";
export {
  OsUserAgentBackend,
  createLinuxSetprivSpawnResolver,
  createSubprocessWorkerSpawnResolver,
  type OsUserAgentBackendOptions,
  type WorkerSpawnResolver,
  type WorkerSpawnSpec,
} from "./infrastructure/pi/worker/os-user-agent-backend.js";
export { runPiWorker, type RunPiWorkerOptions } from "./infrastructure/pi/worker/pi-worker-host.js";
