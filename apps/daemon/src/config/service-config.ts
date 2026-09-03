import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface ServiceConfig {
  dataDir: string;
  agent: {
    maxPendingOperationsPerUser: number;
  };
  channels: {
    feishu: {
      enabled: boolean;
      groupMode: "disabled" | "mention" | "open";
      replyInThread: boolean;
    };
  };
}

export interface ServiceConfigInput {
  dataDir?: string;
  configPath?: string;
  feishuEnabled?: boolean;
  feishuGroupMode?: "disabled" | "mention" | "open";
  feishuReplyInThread?: boolean;
  maxPendingOperationsPerUser?: number;
}

interface ServiceFileShape {
  agent?: {
    maxPendingOperationsPerUser?: number;
  };
  channels?: {
    feishu?: {
      enabled?: boolean;
      groupMode?: "disabled" | "mention" | "open";
      replyInThread?: boolean;
    };
  };
}

const ROOT_KEYS = new Set(["agent", "channels"]);
const AGENT_KEYS = new Set(["maxPendingOperationsPerUser"]);
const CHANNEL_KEYS = new Set(["feishu"]);
const FEISHU_KEYS = new Set(["enabled", "groupMode", "replyInThread"]);

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是 JSON 对象。`);
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`${label} 包含未知字段: ${unknown.join(", ")}`);
}

function parseBoolean(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (value.toLowerCase() === "true") return true;
  if (value.toLowerCase() === "false") return false;
  throw new Error(`${name} 必须是 true 或 false。`);
}

function parsePositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new Error(`${name} 必须是 1 到 100 的整数。`);
  return parsed;
}

function parseGroupMode(value: string | undefined, name: string): ServiceConfig["channels"]["feishu"]["groupMode"] | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "disabled" || value === "mention" || value === "open") return value;
  throw new Error(`${name} 必须是 disabled、mention 或 open。`);
}

function validateFile(value: unknown): ServiceFileShape {
  assertObject(value, "service.json");
  rejectUnknown(value, ROOT_KEYS, "service.json");
  if (value.agent !== undefined) {
    assertObject(value.agent, "service.json.agent");
    rejectUnknown(value.agent, AGENT_KEYS, "service.json.agent");
    if (value.agent.maxPendingOperationsPerUser !== undefined) {
      parsePositiveInteger(String(value.agent.maxPendingOperationsPerUser), "agent.maxPendingOperationsPerUser");
    }
  }
  if (value.channels === undefined) return value as ServiceFileShape;
  assertObject(value.channels, "service.json.channels");
  rejectUnknown(value.channels, CHANNEL_KEYS, "service.json.channels");
  const feishu = value.channels.feishu;
  if (feishu === undefined) return { channels: {} };
  assertObject(feishu, "service.json.channels.feishu");
  rejectUnknown(feishu, FEISHU_KEYS, "service.json.channels.feishu");
  if (feishu.enabled !== undefined && typeof feishu.enabled !== "boolean") throw new Error("channels.feishu.enabled 必须是 boolean。");
  if (feishu.replyInThread !== undefined && typeof feishu.replyInThread !== "boolean") throw new Error("channels.feishu.replyInThread 必须是 boolean。");
  if (feishu.groupMode !== undefined && !["disabled", "mention", "open"].includes(String(feishu.groupMode))) {
    throw new Error("channels.feishu.groupMode 必须是 disabled、mention 或 open。");
  }
  return value as ServiceFileShape;
}

export function parseDaemonArgs(argv: string[]): ServiceConfigInput {
  const result: ServiceConfigInput = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[++index];
      if (!next) throw new Error(`${arg} 缺少参数。`);
      return next;
    };
    if (arg === "--data-dir") result.dataDir = value();
    else if (arg === "--config") result.configPath = value();
    else if (arg === "--max-pending-operations-per-user") result.maxPendingOperationsPerUser = parsePositiveInteger(value(), arg);
    else if (arg === "--feishu-enabled") result.feishuEnabled = true;
    else if (arg === "--feishu-disabled") result.feishuEnabled = false;
    else if (arg === "--feishu-group-mode") result.feishuGroupMode = parseGroupMode(value(), arg);
    else if (arg === "--feishu-reply-in-thread") result.feishuReplyInThread = true;
    else if (arg === "--no-feishu-reply-in-thread") result.feishuReplyInThread = false;
    else throw new Error(`未知 daemon 参数: ${arg}`);
  }
  return result;
}

export async function loadServiceConfig(
  input: ServiceConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServiceConfig> {
  const dataDir = resolve(input.dataDir ?? env.PI_SERVICE_DATA_DIR ?? "./data");
  const configPath = resolve(input.configPath ?? env.PI_SERVICE_CONFIG ?? resolve(dataDir, "config/service.json"));
  let file: ServiceFileShape = {};
  try {
    file = validateFile(JSON.parse(await readFile(configPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`无法加载服务配置 ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const fromFile = file.channels?.feishu;
  return {
    dataDir,
    agent: {
      maxPendingOperationsPerUser: input.maxPendingOperationsPerUser ?? parsePositiveInteger(env.PI_MAX_PENDING_OPERATIONS_PER_USER, "PI_MAX_PENDING_OPERATIONS_PER_USER") ?? file.agent?.maxPendingOperationsPerUser ?? 8,
    },
    channels: {
      feishu: {
        enabled: input.feishuEnabled ?? parseBoolean(env.FEISHU_ENABLED, "FEISHU_ENABLED") ?? fromFile?.enabled ?? false,
        groupMode: input.feishuGroupMode ?? parseGroupMode(env.FEISHU_GROUP_MODE, "FEISHU_GROUP_MODE") ?? fromFile?.groupMode ?? "disabled",
        replyInThread: input.feishuReplyInThread ?? parseBoolean(env.FEISHU_REPLY_IN_THREAD, "FEISHU_REPLY_IN_THREAD") ?? fromFile?.replyInThread ?? true,
      },
    },
  };
}
