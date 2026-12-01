import type { ProviderProtocol } from "../provider/provider-management.js";

export interface GlobalModelDefinitionInput {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
}

export interface GlobalCustomProviderInput {
  id: string;
  name?: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  authHeader?: boolean;
  models: GlobalModelDefinitionInput[];
}

export interface GlobalProviderSummary {
  id: string;
  name?: string;
  baseUrl?: string;
  protocol?: ProviderProtocol;
  models: string[];
  builtInOverride: boolean;
  authConfigured: boolean;
}

export interface GlobalCredentialSummary {
  providerId: string;
  type: string;
}

export interface KnownProviderSummary {
  id: string;
  name: string;
  custom: boolean;
  builtInOverride: boolean;
  authConfigured: boolean;
  modelCount: number;
}

export interface GlobalModelStatus {
  defaultModel?: string;
  defaultModelValid: boolean;
  defaultModelAuthenticated: boolean;
  customProviders: GlobalProviderSummary[];
  storedCredentials: GlobalCredentialSummary[];
  availableProviders: Array<{ id: string; name: string; modelCount: number }>;
  availableModelsCount: number;
  configError?: string;
}

export interface SetGlobalApiKeyResult {
  providerId: string;
  recognized: boolean;
  availableModelsCount: number;
}

export interface GlobalModelCatalog {
  listGlobalModels(): Promise<Array<{ provider: string; models: string[] }>>;
  getGlobalModelStatus?(): Promise<GlobalModelStatus>;
  listKnownProviders?(): Promise<KnownProviderSummary[]>;
  setGlobalDefaultModel?(modelRef: string | null): Promise<{
    defaultModel?: string;
    authenticated: boolean;
  }>;
  setGlobalCustomProvider?(input: GlobalCustomProviderInput): Promise<GlobalProviderSummary>;
  setGlobalBuiltInOverride?(providerId: string, baseUrl: string): Promise<GlobalProviderSummary>;
  removeGlobalProvider?(providerId: string): Promise<{ removed: boolean; referencedByDefault: boolean }>;
  addGlobalProviderModel?(providerId: string, model: GlobalModelDefinitionInput): Promise<GlobalProviderSummary>;
  removeGlobalProviderModel?(providerId: string, modelId: string): Promise<GlobalProviderSummary>;
  discoverModels?(input: {
    baseUrl: string;
    protocol: ProviderProtocol;
    providerId?: string;
    allowPrivate?: boolean;
  }): Promise<Array<{ id: string; name?: string }>>;
  listGlobalCredentials?(): Promise<GlobalCredentialSummary[]>;
  setGlobalApiKey?(providerId: string, apiKey: string): Promise<SetGlobalApiKeyResult>;
  removeGlobalCredential?(providerId: string): Promise<boolean>;
}
