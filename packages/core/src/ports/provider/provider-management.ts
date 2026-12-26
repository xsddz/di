export type ProviderProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface UserModelDefinition {
  id: string;
  name?: string;
}

export interface UserProviderConfig {
  name?: string;
  baseUrl?: string;
  protocol?: ProviderProtocol;
  authHeader?: boolean;
  models?: UserModelDefinition[];
}

export interface ProviderInfo extends UserProviderConfig {
  id: string;
  models: UserModelDefinition[];
  authConfigured: boolean;
  builtInOverride: boolean;
}

export interface ProviderProtocolChoice {
  kind: "protocol-choice";
  token: string;
  providerId: string;
  baseUrl: string;
  expiresAt: number;
}

export interface ProviderDraft {
  kind: "draft";
  operation: "add" | "edit";
  providerId: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  requestedModels: string[];
  models: UserModelDefinition[];
  discovery: "success" | "failed" | "unsupported";
  discoveryError?: string;
  missingRequestedModels: string[];
  authConfigured: boolean;
  preserveBuiltInModels: boolean;
  token: string;
  expiresAt: number;
}

export interface ProviderManagementCapabilities {
  list: boolean;
  customProviders: boolean;
  builtInOverrides: boolean;
  discovery: boolean;
}

export interface ProviderManagement {
  readonly id: string;
  readonly capabilities: ProviderManagementCapabilities;
  list(userId: string): Promise<ProviderInfo[]>;
  get(userId: string, providerId: string): Promise<ProviderInfo | undefined>;
  prepareAuto(userId: string, operation: "add" | "edit", providerId: string, baseUrl: string, requestedModelIds: string[]): Promise<ProviderDraft | ProviderProtocolChoice>;
  chooseProtocol(userId: string, token: string, protocol: string): Promise<ProviderDraft>;
  commit(userId: string, token: string): Promise<ProviderInfo>;
  cancel(userId: string, token: string): Promise<boolean>;
  remove(userId: string, providerId: string): Promise<boolean>;
  /** 删除 pi 内置供应商的用户级覆盖；自定义供应商必须使用 remove。 */
  reset(userId: string, providerId: string): Promise<boolean>;
}
