/**
 * pi SDK 单一防腐蚀适配层（Anti-Corruption Gateway）。
 *
 * 架构约束（由 packages/core/test/architecture.test.ts 强制检查）：
 * - 全仓所有 `@earendil-works/*` 导入必须集中在本目录 `infrastructure/pi/sdk/` 下；
 * - 禁止使用 `as unknown as` 投影绕过 pi SDK 类型检查；
 * - 未来升级 pi 版本时，优先在此集中适配导入、类型和构造差异，降低上层改动面。
 */
export {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  ModelRuntime,
  readStoredCredential,
  resolveModelScopeWithDiagnostics,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionRuntime,
  CompactionResult,
  CreateAgentSessionRuntimeFactory,
  EditOperations,
  ReadOperations,
  SessionEntry,
  SessionInfo,
  ToolDefinition,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";

export type {
  Api,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  ImageContent,
  Model,
  ModelsStore,
  Usage,
} from "@earendil-works/pi-ai";
