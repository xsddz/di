import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  DEFAULT_BROWSER_CONFIG,
  type BrowserConfig,
  type BrowserMode,
  type ChannelInstanceProfile,
} from "@di/core";
import { resolveEffectiveDataDir } from "./cli-defaults.js";

export const FEISHU_INSTANCE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const ALLOWED_DEFAULT_TOOLS = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;

export interface FeishuInstanceConfig {
  enabled: boolean;
  groupMode: "disabled" | "mention" | "open";
  replyInThread: boolean;
  appIdEnv: string;
  appSecretEnv: string;
  domain?: "feishu" | "lark";
  description?: string;
  defaultModel?: string;
  systemPrompt?: string;
  defaultTools?: string[];
  templateDir?: string;
  browserEnabled?: boolean;
}

export type IsolationMode = "none" | "os-user";

export interface IsolationConfig {
  mode: IsolationMode;
  userPrefix: string;
  homeBaseDir: string;
  group: string;
  shell: string;
  idleWorkerTimeoutMs: number;
}

export interface IsolationFileConfig {
  mode?: IsolationMode;
  userPrefix?: string;
  homeBaseDir?: string;
  group?: string;
  shell?: string;
  idleWorkerTimeoutMs?: number;
}

export interface BrowserFileConfig {
  enabled?: boolean;
  mode?: BrowserMode;
  executablePath?: string;
  cdpUrl?: string;
  cdpAuthEnv?: string;
  idleTimeoutMs?: number;
  navigationTimeoutMs?: number;
  allowPrivateNetwork?: boolean;
  persistProfile?: boolean;
  viewport?: { width?: number; height?: number };
  maxPagesPerUser?: number;
}

export interface ServiceBrowserConfig extends BrowserConfig {
  cdpAuthEnv?: string;
}

export interface ServiceConfig {
  dataDir: string;
  agent: { maxPendingOperationsPerUser: number };
  isolation: IsolationConfig;
  browser: ServiceBrowserConfig;
  channels: { feishu: { instances: Record<string, FeishuInstanceConfig> } };
}

export interface ServiceConfigInput {
  dataDir?: string;
  configPath?: string;
  maxPendingOperationsPerUser?: number;
}

export interface FeishuFileConfig {
  enabled?: boolean;
  groupMode?: "disabled" | "mention" | "open";
  replyInThread?: boolean;
  appIdEnv?: string;
  appSecretEnv?: string;
  domain?: "feishu" | "lark";
  description?: string;
  defaultModel?: string;
  systemPrompt?: string;
  defaultTools?: string[];
  templateDir?: string;
  browserEnabled?: boolean;
}

export interface ServiceFileShape {
  agent?: { maxPendingOperationsPerUser?: number };
  isolation?: IsolationFileConfig;
  browser?: BrowserFileConfig;
  channels?: { feishu?: { instances?: Record<string, FeishuFileConfig> } };
}

const ROOT_KEYS = new Set(["agent", "isolation", "browser", "channels"]);
const AGENT_KEYS = new Set(["maxPendingOperationsPerUser"]);
const ISOLATION_KEYS = new Set(["mode", "userPrefix", "homeBaseDir", "group", "shell", "idleWorkerTimeoutMs"]);
const BROWSER_KEYS = new Set([
  "enabled",
  "mode",
  "executablePath",
  "cdpUrl",
  "cdpAuthEnv",
  "idleTimeoutMs",
  "navigationTimeoutMs",
  "allowPrivateNetwork",
  "persistProfile",
  "viewport",
  "maxPagesPerUser",
]);
const BROWSER_VIEWPORT_KEYS = new Set(["width", "height"]);
const USER_PREFIX_PATTERN = /^[a-z][a-z0-9_-]{0,11}$/;
const POSIX_GROUP_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const CHANNEL_KEYS = new Set(["feishu"]);
const FEISHU_KEYS = new Set(["instances"]);
const FEISHU_INSTANCE_KEYS = new Set([
  "enabled",
  "groupMode",
  "replyInThread",
  "appIdEnv",
  "appSecretEnv",
  "domain",
  "description",
  "defaultModel",
  "systemPrompt",
  "defaultTools",
  "templateDir",
  "browserEnabled",
]);
const ALLOWED_TOOL_SET = new Set<string>(ALLOWED_DEFAULT_TOOLS);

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

export function validateFeishuInstanceName(id: string): void {
  if (!FEISHU_INSTANCE_NAME_PATTERN.test(id)) {
    throw new Error(`飞书实例名称无效: ${id}（须为 1–32 个小写字母、数字、下划线或连字符，且以小写字母开头）`);
  }
}

export function defaultFeishuEnvNames(id: string): { appIdEnv: string; appSecretEnv: string } {
  const prefix = `FEISHU_${id.replace(/-/g, "_").toUpperCase()}`;
  return {
    appIdEnv: `${prefix}_APP_ID`,
    appSecretEnv: `${prefix}_APP_SECRET`,
  };
}

function validateInstance(value: unknown, label: string): FeishuFileConfig {
  assertObject(value, label);
  rejectUnknown(value, FEISHU_INSTANCE_KEYS, label);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error(`${label}.enabled 必须是 boolean。`);
  if (value.replyInThread !== undefined && typeof value.replyInThread !== "boolean") throw new Error(`${label}.replyInThread 必须是 boolean。`);
  if (value.groupMode !== undefined && (typeof value.groupMode !== "string" || !["disabled", "mention", "open"].includes(value.groupMode))) {
    throw new Error(`${label}.groupMode 无效。`);
  }
  if (value.domain !== undefined && (typeof value.domain !== "string" || !["feishu", "lark"].includes(value.domain))) {
    throw new Error(`${label}.domain 无效（仅支持 feishu 或 lark）。`);
  }
  for (const key of ["appIdEnv", "appSecretEnv"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || !ENV_VAR_NAME_PATTERN.test(value[key]))) {
      throw new Error(`${label}.${key} 必须是环境变量名称。`);
    }
  }
  if (value.description !== undefined) {
    if (typeof value.description !== "string" || value.description.trim().length === 0 || value.description.trim().length > 120) {
      throw new Error(`${label}.description 必须是 1 到 120 字符的非空字符串。`);
    }
  }
  if (value.defaultModel !== undefined) {
    if (typeof value.defaultModel !== "string") throw new Error(`${label}.defaultModel 必须是字符串。`);
    const trimmed = value.defaultModel.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash === trimmed.length - 1 || /\s/.test(trimmed)) {
      throw new Error(`${label}.defaultModel 格式无效（应为 <provider>/<modelId>）。`);
    }
  }
  if (value.systemPrompt !== undefined) {
    if (typeof value.systemPrompt !== "string" || value.systemPrompt.trim().length === 0 || value.systemPrompt.length > 8000) {
      throw new Error(`${label}.systemPrompt 必须是 1 到 8000 字符的非空字符串。`);
    }
  }
  if (value.defaultTools !== undefined) {
    if (!Array.isArray(value.defaultTools) || value.defaultTools.length === 0) {
      throw new Error(`${label}.defaultTools 必须是非空工具名数组。`);
    }
    for (const tool of value.defaultTools) {
      if (typeof tool !== "string" || !ALLOWED_TOOL_SET.has(tool)) {
        throw new Error(`${label}.defaultTools 包含不支持的工具: ${String(tool)}（支持: ${ALLOWED_DEFAULT_TOOLS.join(", ")}）`);
      }
    }
  }
  if (value.templateDir !== undefined) {
    if (typeof value.templateDir !== "string" || value.templateDir.trim().length === 0) {
      throw new Error(`${label}.templateDir 必须是非空目录路径。`);
    }
  }
  if (value.browserEnabled !== undefined && typeof value.browserEnabled !== "boolean") {
    throw new Error(`${label}.browserEnabled 必须是 boolean。`);
  }
  return value as FeishuFileConfig;
}

function validateFile(value: unknown): ServiceFileShape {
  assertObject(value, "service.json");
  rejectUnknown(value, ROOT_KEYS, "service.json");
  if (value.agent !== undefined) {
    assertObject(value.agent, "service.json.agent");
    rejectUnknown(value.agent, AGENT_KEYS, "service.json.agent");
    if (value.agent.maxPendingOperationsPerUser !== undefined) {
      if (
        typeof value.agent.maxPendingOperationsPerUser !== "number" ||
        !Number.isInteger(value.agent.maxPendingOperationsPerUser) ||
        value.agent.maxPendingOperationsPerUser < 1 ||
        value.agent.maxPendingOperationsPerUser > 100
      ) {
        throw new Error("agent.maxPendingOperationsPerUser 必须是 1 到 100 的整数。");
      }
    }
  }
  if (value.isolation !== undefined) {
    assertObject(value.isolation, "service.json.isolation");
    rejectUnknown(value.isolation, ISOLATION_KEYS, "service.json.isolation");
    if (value.isolation.mode !== undefined && (typeof value.isolation.mode !== "string" || !["none", "os-user"].includes(value.isolation.mode))) {
      throw new Error("service.json.isolation.mode 无效（仅支持 none 或 os-user）。");
    }
    if (value.isolation.userPrefix !== undefined) {
      if (typeof value.isolation.userPrefix !== "string" || !USER_PREFIX_PATTERN.test(value.isolation.userPrefix)) {
        throw new Error("service.json.isolation.userPrefix 须为 1–12 个小写字母/数字/下划线/连字符且以小写字母开头。");
      }
    }
    if (value.isolation.homeBaseDir !== undefined) {
      if (typeof value.isolation.homeBaseDir !== "string" || !isAbsolute(value.isolation.homeBaseDir.trim())) {
        throw new Error("service.json.isolation.homeBaseDir 必须是绝对路径。");
      }
    }
    if (value.isolation.group !== undefined) {
      if (typeof value.isolation.group !== "string" || !POSIX_GROUP_PATTERN.test(value.isolation.group)) {
        throw new Error("service.json.isolation.group 必须是合法 POSIX 组名。");
      }
    }
    if (value.isolation.shell !== undefined) {
      if (typeof value.isolation.shell !== "string" || !isAbsolute(value.isolation.shell.trim())) {
        throw new Error("service.json.isolation.shell 必须是绝对路径。");
      }
    }
    if (value.isolation.idleWorkerTimeoutMs !== undefined) {
      const ms = value.isolation.idleWorkerTimeoutMs;
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 60_000 || ms > 86_400_000) {
        throw new Error("service.json.isolation.idleWorkerTimeoutMs 必须是 60000 到 86400000 之间的整数毫秒值。");
      }
    }
  }
  if (value.browser !== undefined) {
    assertObject(value.browser, "service.json.browser");
    rejectUnknown(value.browser, BROWSER_KEYS, "service.json.browser");
    if (value.browser.enabled !== undefined && typeof value.browser.enabled !== "boolean") {
      throw new Error("service.json.browser.enabled 必须是 boolean。");
    }
    if (value.browser.mode !== undefined && (typeof value.browser.mode !== "string" || !["local", "remote"].includes(value.browser.mode))) {
      throw new Error("service.json.browser.mode 无效（仅支持 local 或 remote）。");
    }
    if (value.browser.executablePath !== undefined) {
      if (typeof value.browser.executablePath !== "string" || (value.browser.executablePath.trim() && !isAbsolute(value.browser.executablePath.trim()))) {
        throw new Error("service.json.browser.executablePath 必须是绝对路径或空字符串。");
      }
    }
    if (value.browser.cdpUrl !== undefined) {
      if (typeof value.browser.cdpUrl !== "string") {
        throw new Error("service.json.browser.cdpUrl 必须是字符串。");
      }
      const trimmedCdp = value.browser.cdpUrl.trim();
      if (trimmedCdp) {
        let parsed: URL;
        try {
          parsed = new URL(trimmedCdp);
        } catch {
          throw new Error("service.json.browser.cdpUrl 不是合法 URL。");
        }
        if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) {
          throw new Error("service.json.browser.cdpUrl 协议必须为 ws://、wss://、http:// 或 https://。");
        }
      }
    }
    if (value.browser.cdpAuthEnv !== undefined) {
      if (typeof value.browser.cdpAuthEnv !== "string" || !ENV_VAR_NAME_PATTERN.test(value.browser.cdpAuthEnv)) {
        throw new Error("service.json.browser.cdpAuthEnv 必须是环境变量名称（如 DI_BROWSER_CDP_TOKEN）。");
      }
    }
    if (value.browser.idleTimeoutMs !== undefined) {
      const ms = value.browser.idleTimeoutMs;
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 10_000 || ms > 3_600_000) {
        throw new Error("service.json.browser.idleTimeoutMs 必须是 10000 到 3600000 之间的整数毫秒值。");
      }
    }
    if (value.browser.navigationTimeoutMs !== undefined) {
      const ms = value.browser.navigationTimeoutMs;
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1_000 || ms > 120_000) {
        throw new Error("service.json.browser.navigationTimeoutMs 必须是 1000 到 120000 之间的整数毫秒值。");
      }
    }
    if (value.browser.allowPrivateNetwork !== undefined && typeof value.browser.allowPrivateNetwork !== "boolean") {
      throw new Error("service.json.browser.allowPrivateNetwork 必须是 boolean。");
    }
    if (value.browser.persistProfile !== undefined && typeof value.browser.persistProfile !== "boolean") {
      throw new Error("service.json.browser.persistProfile 必须是 boolean。");
    }
    if (value.browser.maxPagesPerUser !== undefined) {
      const maxPages = value.browser.maxPagesPerUser;
      if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10) {
        throw new Error("service.json.browser.maxPagesPerUser 必须是 1 到 10 之间的整数。");
      }
    }
    if (value.browser.viewport !== undefined) {
      assertObject(value.browser.viewport, "service.json.browser.viewport");
      rejectUnknown(value.browser.viewport, BROWSER_VIEWPORT_KEYS, "service.json.browser.viewport");
      const vp = value.browser.viewport;
      if (vp.width !== undefined && (typeof vp.width !== "number" || !Number.isInteger(vp.width) || vp.width < 320 || vp.width > 3840)) {
        throw new Error("service.json.browser.viewport.width 必须是 320 到 3840 之间的整数。");
      }
      if (vp.height !== undefined && (typeof vp.height !== "number" || !Number.isInteger(vp.height) || vp.height < 240 || vp.height > 2160)) {
        throw new Error("service.json.browser.viewport.height 必须是 240 到 2160 之间的整数。");
      }
    }
  }
  if (value.channels === undefined) return value as ServiceFileShape;
  assertObject(value.channels, "service.json.channels");
  rejectUnknown(value.channels, CHANNEL_KEYS, "service.json.channels");
  if (value.channels.feishu === undefined) return value as ServiceFileShape;
  assertObject(value.channels.feishu, "service.json.channels.feishu");
  rejectUnknown(value.channels.feishu, FEISHU_KEYS, "service.json.channels.feishu");
  if (value.channels.feishu.instances === undefined) return value as ServiceFileShape;
  assertObject(value.channels.feishu.instances, "service.json.channels.feishu.instances");
  const seenAppIdEnvOwners = new Map<string, string>();
  const seenAppSecretEnvOwners = new Map<string, string>();
  for (const [id, instance] of Object.entries(value.channels.feishu.instances)) {
    validateFeishuInstanceName(id);
    const validated = validateInstance(instance, `service.json.channels.feishu.instances.${id}`);
    const defaults = defaultFeishuEnvNames(id);
    const resolvedAppIdEnv = validated.appIdEnv ?? defaults.appIdEnv;
    const resolvedAppSecretEnv = validated.appSecretEnv ?? defaults.appSecretEnv;
    const prevAppIdOwner = seenAppIdEnvOwners.get(resolvedAppIdEnv);
    if (prevAppIdOwner && prevAppIdOwner !== id) {
      throw new Error(
        `飞书实例 ${prevAppIdOwner} 与 ${id} 的默认环境变量名冲突 (${resolvedAppIdEnv})，请为其中一个指定 --app-id-env / --app-secret-env 或改名。`,
      );
    }
    const prevSecretOwner = seenAppSecretEnvOwners.get(resolvedAppSecretEnv);
    if (prevSecretOwner && prevSecretOwner !== id) {
      throw new Error(
        `飞书实例 ${prevSecretOwner} 与 ${id} 的默认环境变量名冲突 (${resolvedAppSecretEnv})，请为其中一个指定 --app-id-env / --app-secret-env 或改名。`,
      );
    }
    seenAppIdEnvOwners.set(resolvedAppIdEnv, id);
    seenAppSecretEnvOwners.set(resolvedAppSecretEnv, id);
  }
  return value as ServiceFileShape;
}

function resolvedInstance(id: string, value: FeishuFileConfig): FeishuInstanceConfig {
  const defaults = defaultFeishuEnvNames(id);
  return {
    enabled: value.enabled ?? false,
    groupMode: value.groupMode ?? "disabled",
    replyInThread: value.replyInThread ?? true,
    appIdEnv: value.appIdEnv ?? defaults.appIdEnv,
    appSecretEnv: value.appSecretEnv ?? defaults.appSecretEnv,
    ...(value.domain ? { domain: value.domain } : {}),
    ...(value.description?.trim() ? { description: value.description.trim() } : {}),
    ...(value.defaultModel?.trim() ? { defaultModel: value.defaultModel.trim() } : {}),
    ...(value.systemPrompt?.trim() ? { systemPrompt: value.systemPrompt.trim() } : {}),
    ...(value.defaultTools?.length ? { defaultTools: [...new Set(value.defaultTools)] } : {}),
    ...(value.templateDir?.trim() ? { templateDir: value.templateDir.trim() } : {}),
    ...(value.browserEnabled !== undefined ? { browserEnabled: value.browserEnabled } : {}),
  };
}

/** 将飞书实例配置映射为 Core 渠道无关的 ChannelInstanceProfile（相对 templateDir 相对 {dataDir}/config 解析）。 */
export function resolveFeishuInstanceProfile(
  dataDir: string,
  instance?: FeishuInstanceConfig,
): ChannelInstanceProfile | undefined {
  if (!instance) return undefined;
  const templateDir = instance.templateDir
    ? (isAbsolute(instance.templateDir) ? instance.templateDir : resolve(dataDir, "config", instance.templateDir))
    : undefined;
  if (
    !instance.defaultModel &&
    !instance.systemPrompt &&
    !instance.defaultTools?.length &&
    !templateDir &&
    instance.browserEnabled === undefined
  ) {
    return undefined;
  }
  return {
    ...(instance.defaultModel ? { defaultModel: instance.defaultModel } : {}),
    ...(instance.systemPrompt ? { systemPrompt: instance.systemPrompt } : {}),
    ...(instance.defaultTools?.length ? { defaultTools: instance.defaultTools } : {}),
    ...(templateDir ? { templateDir } : {}),
    ...(instance.browserEnabled !== undefined ? { browserEnabled: instance.browserEnabled } : {}),
  };
}

export function resolveServicePaths(input: ServiceConfigInput = {}, env: NodeJS.ProcessEnv = process.env): {
  dataDir: string;
  configPath: string;
} {
  const dataDir = resolveEffectiveDataDir(input.dataDir, env);
  const envConfig = env.PI_SERVICE_CONFIG?.trim() || undefined;
  const configPath = resolve(input.configPath?.trim() || envConfig || resolve(dataDir, "config/service.json"));
  return { dataDir, configPath };
}

export async function readRawServiceFile(configPath: string): Promise<{ exists: boolean; data: ServiceFileShape }> {
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as unknown;
    return { exists: true, data: validateFile(parsed) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, data: {} };
    }
    throw new Error(`无法加载服务配置 ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function writeServiceFileAtomic(configPath: string, data: ServiceFileShape): Promise<void> {
  validateFile(data);
  await mkdir(dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmp, configPath);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** 原子新增或更新 service.json 中的单个飞书实例配置。 */
export async function mutateFeishuInstanceConfig(
  input: ServiceConfigInput,
  instanceId: string,
  updater: (current: FeishuFileConfig | undefined) => FeishuFileConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  configPath: string;
  previous?: FeishuInstanceConfig;
  current?: FeishuInstanceConfig;
  allInstances: Record<string, FeishuInstanceConfig>;
}> {
  validateFeishuInstanceName(instanceId);
  const { configPath } = resolveServicePaths(input, env);
  const { data } = await readRawServiceFile(configPath);
  const existingInstances = { ...(data.channels?.feishu?.instances ?? {}) };
  const previousRaw = existingInstances[instanceId];
  const previous = previousRaw ? resolvedInstance(instanceId, previousRaw) : undefined;
  const nextRaw = updater(previousRaw ? structuredClone(previousRaw) : undefined);

  if (nextRaw === undefined) {
    delete existingInstances[instanceId];
  } else {
    // 清理 undefined 键，避免落盘脏字段
    const cleaned = Object.fromEntries(
      Object.entries(nextRaw).filter(([, value]) => value !== undefined),
    ) as FeishuFileConfig;
    existingInstances[instanceId] = cleaned;
  }

  const nextFile: ServiceFileShape = {
    agent: data.agent ?? { maxPendingOperationsPerUser: 8 },
    ...(data.isolation ? { isolation: data.isolation } : {}),
    ...(data.browser ? { browser: data.browser } : {}),
    channels: {
      ...(data.channels ?? {}),
      feishu: {
        ...(data.channels?.feishu ?? {}),
        instances: existingInstances,
      },
    },
  };
  await writeServiceFileAtomic(configPath, nextFile);

  const allInstances = Object.fromEntries(
    Object.entries(existingInstances).map(([id, value]) => [id, resolvedInstance(id, value)]),
  );
  return {
    configPath,
    previous,
    current: allInstances[instanceId],
    allInstances,
  };
}

export function resolveIsolationConfig(file?: IsolationFileConfig): IsolationConfig {
  return {
    mode: file?.mode ?? "none",
    userPrefix: file?.userPrefix ?? "di_",
    homeBaseDir: file?.homeBaseDir?.trim() || "/home",
    group: file?.group ?? "di-users",
    shell: file?.shell?.trim() || "/bin/bash",
    idleWorkerTimeoutMs: file?.idleWorkerTimeoutMs ?? 30 * 60 * 1000,
  };
}

/** 原子更新 service.json 中的 isolation 配置段。 */
export async function mutateIsolationConfig(
  input: ServiceConfigInput,
  isolation: IsolationFileConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ configPath: string; isolation: IsolationConfig }> {
  const { configPath } = resolveServicePaths(input, env);
  const { data } = await readRawServiceFile(configPath);
  const merged = Object.fromEntries(
    Object.entries({ ...(data.isolation ?? {}), ...isolation }).filter(([, v]) => v !== undefined),
  ) as IsolationFileConfig;
  const nextFile: ServiceFileShape = {
    agent: data.agent ?? { maxPendingOperationsPerUser: 8 },
    isolation: merged,
    ...(data.browser ? { browser: data.browser } : {}),
    channels: data.channels ?? { feishu: { instances: {} } },
  };
  await writeServiceFileAtomic(configPath, nextFile);
  return { configPath, isolation: resolveIsolationConfig(merged) };
}

export function resolveBrowserConfig(
  file?: BrowserFileConfig,
  env: NodeJS.ProcessEnv = process.env,
): ServiceBrowserConfig {
  const cdpAuthEnv = file?.cdpAuthEnv?.trim() || undefined;
  const cdpAuthToken = cdpAuthEnv ? env[cdpAuthEnv]?.trim() || undefined : undefined;
  const executablePath = file?.executablePath?.trim() || undefined;
  const cdpUrl = file?.cdpUrl?.trim() || undefined;
  return {
    enabled: file?.enabled ?? DEFAULT_BROWSER_CONFIG.enabled,
    mode: file?.mode ?? DEFAULT_BROWSER_CONFIG.mode,
    ...(executablePath ? { executablePath } : {}),
    ...(cdpUrl ? { cdpUrl } : {}),
    ...(cdpAuthEnv ? { cdpAuthEnv } : {}),
    ...(cdpAuthToken ? { cdpAuthToken } : {}),
    idleTimeoutMs: file?.idleTimeoutMs ?? DEFAULT_BROWSER_CONFIG.idleTimeoutMs,
    navigationTimeoutMs: file?.navigationTimeoutMs ?? DEFAULT_BROWSER_CONFIG.navigationTimeoutMs,
    allowPrivateNetwork: file?.allowPrivateNetwork ?? DEFAULT_BROWSER_CONFIG.allowPrivateNetwork,
    persistProfile: file?.persistProfile ?? DEFAULT_BROWSER_CONFIG.persistProfile,
    viewport: {
      width: file?.viewport?.width ?? DEFAULT_BROWSER_CONFIG.viewport.width,
      height: file?.viewport?.height ?? DEFAULT_BROWSER_CONFIG.viewport.height,
    },
    maxPagesPerUser: file?.maxPagesPerUser ?? DEFAULT_BROWSER_CONFIG.maxPagesPerUser,
  };
}

/** 原子更新 service.json 中的 browser 配置段。 */
export async function mutateBrowserConfig(
  input: ServiceConfigInput,
  browser: BrowserFileConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ configPath: string; browser: ServiceBrowserConfig }> {
  const { configPath } = resolveServicePaths(input, env);
  const { data } = await readRawServiceFile(configPath);
  const merged = Object.fromEntries(
    Object.entries({ ...(data.browser ?? {}), ...browser }).filter(([, v]) => v !== undefined),
  ) as BrowserFileConfig;
  const nextFile: ServiceFileShape = {
    agent: data.agent ?? { maxPendingOperationsPerUser: 8 },
    ...(data.isolation ? { isolation: data.isolation } : {}),
    browser: merged,
    channels: data.channels ?? { feishu: { instances: {} } },
  };
  await writeServiceFileAtomic(configPath, nextFile);
  return { configPath, browser: resolveBrowserConfig(merged, env) };
}

export interface DuplicateFeishuAppId {
  domain: "feishu" | "lark";
  appId: string;
  instanceIds: string[];
}

/** 找出所有已启用且解析到相同 (domain, App ID) 的飞书实例组，防止同一飞书应用建立多条长连接互相抢占事件。 */
export function findDuplicateFeishuAppIds(
  instances: Record<string, FeishuInstanceConfig>,
  env: NodeJS.ProcessEnv = process.env,
): DuplicateFeishuAppId[] {
  const groups = new Map<string, { domain: "feishu" | "lark"; appId: string; instanceIds: string[] }>();
  for (const [instanceId, instance] of Object.entries(instances).sort(([a], [b]) => a.localeCompare(b))) {
    if (!instance.enabled) continue;
    const appId = env[instance.appIdEnv]?.trim();
    if (!appId) continue;
    const domain = instance.domain ?? "feishu";
    const key = `${domain}:${appId}`;
    const entry = groups.get(key) ?? { domain, appId, instanceIds: [] };
    entry.instanceIds.push(instanceId);
    groups.set(key, entry);
  }
  return [...groups.values()].filter((entry) => entry.instanceIds.length > 1);
}

/** 查找已绑定指定飞书 App ID 的其他实例名称。 */
export function findFeishuInstancesByAppId(
  instances: Record<string, FeishuInstanceConfig>,
  appId: string,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    domain?: "feishu" | "lark";
    excludeInstanceId?: string;
    enabledOnly?: boolean;
  } = {},
): string[] {
  const targetAppId = appId.trim();
  if (!targetAppId) return [];
  const targetDomain = options.domain ?? "feishu";
  const enabledOnly = options.enabledOnly ?? true;
  const matches: string[] = [];
  for (const [instanceId, instance] of Object.entries(instances).sort(([a], [b]) => a.localeCompare(b))) {
    if (options.excludeInstanceId && instanceId === options.excludeInstanceId) continue;
    if (enabledOnly && !instance.enabled) continue;
    const domain = instance.domain ?? "feishu";
    if (domain !== targetDomain) continue;
    if (env[instance.appIdEnv]?.trim() === targetAppId) {
      matches.push(instanceId);
    }
  }
  return matches;
}

export async function loadServiceConfig(input: ServiceConfigInput = {}, env: NodeJS.ProcessEnv = process.env): Promise<ServiceConfig> {
  const { dataDir, configPath } = resolveServicePaths(input, env);
  const { data: file } = await readRawServiceFile(configPath);
  const instances = Object.fromEntries(
    Object.entries(file.channels?.feishu?.instances ?? {}).map(([id, value]) => [id, resolvedInstance(id, value)]),
  );
  return {
    dataDir,
    agent: {
      maxPendingOperationsPerUser: input.maxPendingOperationsPerUser ?? parsePositiveInteger(env.PI_MAX_PENDING_OPERATIONS_PER_USER, "PI_MAX_PENDING_OPERATIONS_PER_USER") ?? file.agent?.maxPendingOperationsPerUser ?? 8,
    },
    isolation: resolveIsolationConfig(file.isolation),
    browser: resolveBrowserConfig(file.browser, env),
    channels: { feishu: { instances } },
  };
}
