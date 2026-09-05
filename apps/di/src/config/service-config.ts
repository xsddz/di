import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface FeishuInstanceConfig {
  enabled: boolean;
  groupMode: "disabled" | "mention" | "open";
  replyInThread: boolean;
  appIdEnv: string;
  appSecretEnv: string;
}

export interface ServiceConfig {
  dataDir: string;
  agent: { maxPendingOperationsPerUser: number };
  channels: { feishu: { instances: Record<string, FeishuInstanceConfig> } };
}

export interface ServiceConfigInput {
  dataDir?: string;
  configPath?: string;
  feishuEnabled?: boolean;
  feishuGroupMode?: "disabled" | "mention" | "open";
  feishuReplyInThread?: boolean;
  maxPendingOperationsPerUser?: number;
}

interface FeishuFileConfig {
  enabled?: boolean;
  groupMode?: "disabled" | "mention" | "open";
  replyInThread?: boolean;
  appIdEnv?: string;
  appSecretEnv?: string;
}

interface ServiceFileShape {
  agent?: { maxPendingOperationsPerUser?: number };
  channels?: {
    feishu?: FeishuFileConfig & { instances?: Record<string, FeishuFileConfig> };
  };
}

const ROOT_KEYS = new Set(["agent", "channels"]);
const AGENT_KEYS = new Set(["maxPendingOperationsPerUser"]);
const CHANNEL_KEYS = new Set(["feishu"]);
const FEISHU_KEYS = new Set(["enabled", "groupMode", "replyInThread", "appIdEnv", "appSecretEnv", "instances"]);
const FEISHU_INSTANCE_KEYS = new Set(["enabled", "groupMode", "replyInThread", "appIdEnv", "appSecretEnv"]);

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

function parseGroupMode(value: string | undefined, name: string): FeishuInstanceConfig["groupMode"] | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "disabled" || value === "mention" || value === "open") return value;
  throw new Error(`${name} 必须是 disabled、mention 或 open。`);
}

function validateInstance(value: unknown, label: string, allowed = FEISHU_INSTANCE_KEYS): FeishuFileConfig {
  assertObject(value, label);
  rejectUnknown(value, allowed, label);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error(`${label}.enabled 必须是 boolean。`);
  if (value.replyInThread !== undefined && typeof value.replyInThread !== "boolean") throw new Error(`${label}.replyInThread 必须是 boolean。`);
  if (value.groupMode !== undefined && !["disabled", "mention", "open"].includes(String(value.groupMode))) throw new Error(`${label}.groupMode 无效。`);
  for (const key of ["appIdEnv", "appSecretEnv"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(value[key]))) {
      throw new Error(`${label}.${key} 必须是环境变量名称。`);
    }
  }
  return value as FeishuFileConfig;
}

function validateFile(value: unknown): ServiceFileShape {
  assertObject(value, "service.json");
  rejectUnknown(value, ROOT_KEYS, "service.json");
  if (value.agent !== undefined) {
    assertObject(value.agent, "service.json.agent");
    rejectUnknown(value.agent, AGENT_KEYS, "service.json.agent");
    if (value.agent.maxPendingOperationsPerUser !== undefined) parsePositiveInteger(String(value.agent.maxPendingOperationsPerUser), "agent.maxPendingOperationsPerUser");
  }
  if (value.channels === undefined) return value as ServiceFileShape;
  assertObject(value.channels, "service.json.channels");
  rejectUnknown(value.channels, CHANNEL_KEYS, "service.json.channels");
  if (value.channels.feishu === undefined) return value as ServiceFileShape;
  const feishu = validateInstance(value.channels.feishu, "service.json.channels.feishu", FEISHU_KEYS) as FeishuFileConfig & { instances?: unknown };
  if (feishu.instances !== undefined) {
    assertObject(feishu.instances, "service.json.channels.feishu.instances");
    for (const [id, instance] of Object.entries(feishu.instances)) {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`飞书实例名称无效: ${id}`);
      validateInstance(instance, `service.json.channels.feishu.instances.${id}`);
    }
  }
  return value as ServiceFileShape;
}

function resolvedInstance(id: string, value: FeishuFileConfig = {}): FeishuInstanceConfig {
  const prefix = `FEISHU_${id.replace(/-/g, "_").toUpperCase()}`;
  return {
    enabled: value.enabled ?? false,
    groupMode: value.groupMode ?? "disabled",
    replyInThread: value.replyInThread ?? true,
    appIdEnv: value.appIdEnv ?? (id === "default" ? "FEISHU_APP_ID" : `${prefix}_APP_ID`),
    appSecretEnv: value.appSecretEnv ?? (id === "default" ? "FEISHU_APP_SECRET" : `${prefix}_APP_SECRET`),
  };
}

export async function loadServiceConfig(input: ServiceConfigInput = {}, env: NodeJS.ProcessEnv = process.env): Promise<ServiceConfig> {
  const dataDir = resolve(input.dataDir ?? env.PI_SERVICE_DATA_DIR ?? "./data");
  const configPath = resolve(input.configPath ?? env.PI_SERVICE_CONFIG ?? resolve(dataDir, "config/service.json"));
  let file: ServiceFileShape = {};
  try {
    file = validateFile(JSON.parse(await readFile(configPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`无法加载服务配置 ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const feishu = file.channels?.feishu ?? {};
  const instances: Record<string, FeishuInstanceConfig> = {};
  for (const [id, value] of Object.entries(feishu.instances ?? {})) instances[id] = resolvedInstance(id, value);
  const hasLegacy = feishu.enabled !== undefined || feishu.groupMode !== undefined || feishu.replyInThread !== undefined || input.feishuEnabled !== undefined || env.FEISHU_ENABLED !== undefined || Object.keys(instances).length === 0;
  if (hasLegacy) {
    instances.default = resolvedInstance("default", {
      enabled: input.feishuEnabled ?? parseBoolean(env.FEISHU_ENABLED, "FEISHU_ENABLED") ?? feishu.enabled ?? false,
      groupMode: input.feishuGroupMode ?? parseGroupMode(env.FEISHU_GROUP_MODE, "FEISHU_GROUP_MODE") ?? feishu.groupMode ?? "disabled",
      replyInThread: input.feishuReplyInThread ?? parseBoolean(env.FEISHU_REPLY_IN_THREAD, "FEISHU_REPLY_IN_THREAD") ?? feishu.replyInThread ?? true,
      appIdEnv: feishu.appIdEnv,
      appSecretEnv: feishu.appSecretEnv,
    });
  }

  return {
    dataDir,
    agent: {
      maxPendingOperationsPerUser: input.maxPendingOperationsPerUser ?? parsePositiveInteger(env.PI_MAX_PENDING_OPERATIONS_PER_USER, "PI_MAX_PENDING_OPERATIONS_PER_USER") ?? file.agent?.maxPendingOperationsPerUser ?? 8,
    },
    channels: { feishu: { instances } },
  };
}
