import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface CliDefaults {
  dataDir?: string;
}

export const SYSTEM_CLI_CONFIG_PATH = "/etc/di/cli.json";

/** 解析当前用户的 CLI 默认配置文件路径（用于记住默认 dataDir）。 */
export function resolveUserCliConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicitDir = env.DI_CONFIG_DIR?.trim();
  if (explicitDir) return resolve(explicitDir, "cli.json");
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return resolve(xdg, "di", "cli.json");
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (!home) return undefined;
  return resolve(home, ".config", "di", "cli.json");
}

function readDataDirFromFile(filePath: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const raw = (parsed as CliDefaults).dataDir;
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    return resolve(raw.trim());
  } catch {
    return undefined;
  }
}

/** 读取本机已保存的默认 dataDir（先查用户级 ~/.config/di/cli.json，再查 POSIX 系统级 /etc/di/cli.json）。 */
export function readSavedDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const userPath = resolveUserCliConfigPath(env);
  if (userPath) {
    const saved = readDataDirFromFile(userPath);
    if (saved) return saved;
  }
  const hasExplicitConfigDir = Boolean(env.DI_CONFIG_DIR?.trim());
  const hasHomeContext = Boolean(env.HOME?.trim() || env.USERPROFILE?.trim() || env.XDG_CONFIG_HOME?.trim());
  if (process.platform !== "win32" && !hasExplicitConfigDir && hasHomeContext && env.DI_NO_SYSTEM_CLI_CONFIG !== "1") {
    return readDataDirFromFile(SYSTEM_CLI_CONFIG_PATH);
  }
  return undefined;
}

/**
 * 统一解析生效的数据目录：
 * 优先级：显式 --data-dir > PI_SERVICE_DATA_DIR > 已保存的本机默认 dataDir > ./data
 */
export function resolveEffectiveDataDir(
  explicitDataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitDataDir?.trim()) return resolve(explicitDataDir.trim());
  if (env.PI_SERVICE_DATA_DIR?.trim()) return resolve(env.PI_SERVICE_DATA_DIR.trim());
  const saved = readSavedDefaultDataDir(env);
  if (saved) return saved;
  return resolve("./data");
}

/** 计算交互式安装向导的推荐默认数据目录。 */
export function recommendedDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_SERVICE_DATA_DIR?.trim()) return resolve(env.PI_SERVICE_DATA_DIR.trim());
  const saved = readSavedDefaultDataDir(env);
  if (saved) return saved;
  if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    return "/var/lib/di";
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (home) return join(home, ".local", "share", "di");
  return resolve("./data");
}

/** 将 dataDir 原子保存为本机 CLI 默认配置；支持显式保存至用户目录或 /etc/di/cli.json。 */
export async function saveDefaultDataDir(
  dataDir: string,
  options: { system?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const targetPath = options.system
    ? SYSTEM_CLI_CONFIG_PATH
    : resolveUserCliConfigPath(env);
  if (!targetPath) {
    throw new Error("无法确定 CLI 默认配置文件路径（缺少 HOME 或 DI_CONFIG_DIR 环境变量）。");
  }
  const resolvedDataDir = resolve(dataDir);
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  const payload: CliDefaults = { dataDir: resolvedDataDir };
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  if (options.system) {
    await chmod(dirname(targetPath), 0o755).catch(() => undefined);
    await chmod(tmp, 0o644).catch(() => undefined);
  }
  await rename(tmp, targetPath);
  return targetPath;
}
