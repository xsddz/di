import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface FeishuInstanceConfig {
  enabled: boolean;
  groupMode: "disabled" | "mention" | "open";
  replyInThread: boolean;
  appIdEnv: string;
  appSecretEnv: string;
  domain?: "feishu" | "lark";
}

export interface ServiceConfig {
  dataDir: string;
  agent: { maxPendingOperationsPerUser: number };
  channels: { feishu: { instances: Record<string, FeishuInstanceConfig> } };
}

export interface ServiceConfigInput {
  dataDir?: string;
  configPath?: string;
  maxPendingOperationsPerUser?: number;
}

interface FeishuFileConfig {
  enabled?: boolean;
  groupMode?: "disabled" | "mention" | "open";
  replyInThread?: boolean;
  appIdEnv?: string;
  appSecretEnv?: string;
  domain?: "feishu" | "lark";
}

interface ServiceFileShape {
  agent?: { maxPendingOperationsPerUser?: number };
  channels?: { feishu?: { instances?: Record<string, FeishuFileConfig> } };
}

const ROOT_KEYS = new Set(["agent", "channels"]);
const AGENT_KEYS = new Set(["maxPendingOperationsPerUser"]);
const CHANNEL_KEYS = new Set(["feishu"]);
const FEISHU_KEYS = new Set(["instances"]);
const FEISHU_INSTANCE_KEYS = new Set(["enabled", "groupMode", "replyInThread", "appIdEnv", "appSecretEnv", "domain"]);

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是 JSON 对象。`);
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`${label} 包含未知字段: ${unknown.join(", ")}`);
}

function parsePositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new Error(`${name} 必须是 1 到 100 的整数。`);
  return parsed;
}

function validateInstance(value: unknown, label: string): FeishuFileConfig {
  assertObject(value, label);
  rejectUnknown(value, FEISHU_INSTANCE_KEYS, label);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error(`${label}.enabled 必须是 boolean。`);
  if (value.replyInThread !== undefined && typeof value.replyInThread !== "boolean") throw new Error(`${label}.replyInThread 必须是 boolean。`);
  if (value.groupMode !== undefined && !["disabled", "mention", "open"].includes(String(value.groupMode))) throw new Error(`${label}.groupMode 无效。`);
  if (value.domain !== undefined && !["feishu", "lark"].includes(String(value.domain))) throw new Error(`${label}.domain 无效（仅支持 feishu 或 lark）。`);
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
  assertObject(value.channels.feishu, "service.json.channels.feishu");
  rejectUnknown(value.channels.feishu, FEISHU_KEYS, "service.json.channels.feishu");
  if (value.channels.feishu.instances === undefined) return value as ServiceFileShape;
  assertObject(value.channels.feishu.instances, "service.json.channels.feishu.instances");
  for (const [id, instance] of Object.entries(value.channels.feishu.instances)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`飞书实例名称无效: ${id}`);
    validateInstance(instance, `service.json.channels.feishu.instances.${id}`);
  }
  return value as ServiceFileShape;
}

function resolvedInstance(id: string, value: FeishuFileConfig): FeishuInstanceConfig {
  const prefix = `FEISHU_${id.replace(/-/g, "_").toUpperCase()}`;
  return {
    enabled: value.enabled ?? false,
    groupMode: value.groupMode ?? "disabled",
    replyInThread: value.replyInThread ?? true,
    appIdEnv: value.appIdEnv ?? `${prefix}_APP_ID`,
    appSecretEnv: value.appSecretEnv ?? `${prefix}_APP_SECRET`,
    ...(value.domain ? { domain: value.domain } : {}),
  };
}

export function resolveServicePaths(input: ServiceConfigInput = {}, env: NodeJS.ProcessEnv = process.env): {
  dataDir: string;
  configPath: string;
} {
  const dataDir = resolve(input.dataDir ?? env.PI_SERVICE_DATA_DIR ?? "./data");
  const configPath = resolve(input.configPath ?? env.PI_SERVICE_CONFIG ?? resolve(dataDir, "config/service.json"));
  return { dataDir, configPath };
}

export async function loadServiceConfig(input: ServiceConfigInput = {}, env: NodeJS.ProcessEnv = process.env): Promise<ServiceConfig> {
  const { dataDir, configPath } = resolveServicePaths(input, env);
  let file: ServiceFileShape = {};
  try {
    file = validateFile(JSON.parse(await readFile(configPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`无法加载服务配置 ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const instances = Object.fromEntries(
    Object.entries(file.channels?.feishu?.instances ?? {}).map(([id, value]) => [id, resolvedInstance(id, value)]),
  );
  return {
    dataDir,
    agent: {
      maxPendingOperationsPerUser: input.maxPendingOperationsPerUser ?? parsePositiveInteger(env.PI_MAX_PENDING_OPERATIONS_PER_USER, "PI_MAX_PENDING_OPERATIONS_PER_USER") ?? file.agent?.maxPendingOperationsPerUser ?? 8,
    },
    channels: { feishu: { instances } },
  };
}
