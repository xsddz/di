import type { OpenUserRuntimeInput } from "./agent-backend.js";

export interface MigratedMessage {
  role: "user" | "assistant";
  text: string;
  timestamp: number;
}

export interface MigratedSession {
  sourceSessionId: string;
  name?: string;
  model?: { provider: string; id: string };
  created: number;
  modified: number;
  messages: MigratedMessage[];
  warnings: string[];
}

/** Agent 会话迁移稳定格式；不包含凭据、Provider 配置、工具内部状态或服务器路径。 */
export interface AgentMigrationBundle {
  format: "di.agent-migration";
  version: 1;
  sourceBackendId: string;
  userId: string;
  conversationScope?: OpenUserRuntimeInput["conversationScope"];
  exportedAt: number;
  integrity: { algorithm: "sha256"; digest: string };
  sessions: MigratedSession[];
  warnings: string[];
}

export interface AgentMigrationPreflight {
  compatible: boolean;
  sessions: number;
  messages: number;
  warnings: string[];
  unsupported: string[];
}

export function validateMigrationBundleShape(bundle: AgentMigrationBundle): string[] {
  const unsupported: string[] = [];
  if (
    !bundle ||
    typeof bundle !== "object" ||
    !Array.isArray(bundle.sessions) ||
    !Array.isArray(bundle.warnings) ||
    bundle.warnings.some((item) => typeof item !== "string")
  ) {
    return ["session-shape"];
  }
  for (const session of bundle.sessions) {
    const validName = session?.name === undefined || typeof session.name === "string";
    const validModel =
      session?.model === undefined ||
      (Boolean(session.model) &&
        typeof session.model === "object" &&
        typeof session.model.provider === "string" &&
        session.model.provider.trim().length > 0 &&
        typeof session.model.id === "string" &&
        session.model.id.trim().length > 0);
    if (
      !session ||
      typeof session !== "object" ||
      typeof session.sourceSessionId !== "string" ||
      !session.sourceSessionId.trim() ||
      !Number.isFinite(session.created) ||
      !Number.isFinite(session.modified) ||
      !Array.isArray(session.messages) ||
      !Array.isArray(session.warnings) ||
      session.warnings.some((item) => typeof item !== "string") ||
      !validName ||
      !validModel
    ) {
      unsupported.push("session-shape");
      break;
    }
    if (session.messages.some((message) =>
      !message ||
      typeof message !== "object" ||
      (message.role !== "user" && message.role !== "assistant") ||
      typeof message.text !== "string" || !Number.isFinite(message.timestamp)
    )) {
      unsupported.push("message-shape");
      break;
    }
  }
  return unsupported;
}

export interface AgentMigrationImportResult {
  importedSessions: number;
  importedMessages: number;
  sessionIds: string[];
  warnings: string[];
}

/**
 * Backend 会话数据迁移端口。Provider 和 Credential 使用各自协议，不进入迁移包。
 * 调用方必须明确指定用户与 Conversation Scope，Backend 不枚举或反推原始渠道 Scope ID。
 */
export interface AgentDataMigration {
  readonly id: string;
  exportSessions(input: OpenUserRuntimeInput): Promise<AgentMigrationBundle>;
  preflightImport(input: OpenUserRuntimeInput, bundle: AgentMigrationBundle): Promise<AgentMigrationPreflight>;
  importSessions(input: OpenUserRuntimeInput, bundle: AgentMigrationBundle): Promise<AgentMigrationImportResult>;
}
