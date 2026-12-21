import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveEffectiveDataDir } from "./cli-defaults.js";

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatEnvValue(value: string): string {
  if (!value) return '""';
  if (/[\s#"'\\=\r\n]/.test(value)) {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
    return `"${escaped}"`;
  }
  return value;
}

function lineKey(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
  const eq = withoutExport.indexOf("=");
  if (eq <= 0) return undefined;
  const key = withoutExport.slice(0, eq).trim();
  return KEY_PATTERN.test(key) ? key : undefined;
}

/** 默认守护进程环境文件路径：{dataDir}/config/daemon.env */
export function defaultEnvFilePath(dataDir: string): string {
  return resolve(dataDir, "config/daemon.env");
}

function parseQuotedEnvValue(rawValue: string, lineNumber: number): string {
  const quote = rawValue[0]!;
  if (quote === "'") {
    const closeIdx = rawValue.indexOf("'", 1);
    if (closeIdx < 0) throw new Error(`环境文件第 ${lineNumber} 行单引号未闭合。`);
    const trailing = rawValue.slice(closeIdx + 1).trim();
    if (trailing && !trailing.startsWith("#")) {
      throw new Error(`环境文件第 ${lineNumber} 行引号后存在无效字符。`);
    }
    return rawValue.slice(1, closeIdx);
  }
  let result = "";
  let closed = false;
  let endIndex = -1;
  for (let i = 1; i < rawValue.length; i++) {
    const char = rawValue[i]!;
    if (char === "\\" && i + 1 < rawValue.length) {
      const next = rawValue[++i]!;
      if (next === "n") result += "\n";
      else if (next === "r") result += "\r";
      else if (next === "t") result += "\t";
      else result += next;
      continue;
    }
    if (char === '"') {
      closed = true;
      endIndex = i;
      break;
    }
    result += char;
  }
  if (!closed) throw new Error(`环境文件第 ${lineNumber} 行双引号未闭合。`);
  const trailing = rawValue.slice(endIndex + 1).trim();
  if (trailing && !trailing.startsWith("#")) {
    throw new Error(`环境文件第 ${lineNumber} 行引号后存在无效字符。`);
  }
  return result;
}

/** 解析标准 KEY=VALUE 环境文件；不打印值，不执行插值或命令替换。 */
export function parseEnvFile(content: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) {
      throw new Error(`环境文件第 ${index + 1} 行格式无效（应为 KEY=VALUE）。`);
    }
    const key = withoutExport.slice(0, eq).trim();
    if (!KEY_PATTERN.test(key)) {
      throw new Error(`环境文件第 ${index + 1} 行环境变量名无效: ${key}`);
    }
    const rawValue = withoutExport.slice(eq + 1).trim();
    let value: string;
    if (rawValue.startsWith("'") || rawValue.startsWith('"')) {
      value = parseQuotedEnvValue(rawValue, index + 1);
    } else {
      const commentIdx = rawValue.search(/\s+#/);
      value = (commentIdx >= 0 ? rawValue.slice(0, commentIdx) : rawValue).trim();
    }
    entries[key] = value;
  }
  return entries;
}

/** 读取环境文件并按“已有进程环境变量优先”原则合并；返回合并副本。 */
export async function loadEnvFile(
  filePath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string; env: NodeJS.ProcessEnv; loadedKeys: string[] }> {
  const resolved = resolve(filePath);
  let content: string;
  try {
    content = await readFile(resolved, "utf-8");
  } catch (error) {
    throw new Error(`无法读取环境文件 ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = parseEnvFile(content);
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const loadedKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined || env[key] === "") {
      env[key] = value;
      loadedKeys.push(key);
    }
  }
  return { path: resolved, env, loadedKeys };
}

/**
 * 解析并加载有效环境文件：
 * 优先级为 已有进程环境变量 > 显式 --env-file > 默认 {dataDir}/config/daemon.env（存在则自动加载）。
 */
export async function loadEffectiveEnv(
  options: { dataDir?: string; envFile?: string },
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ path?: string; explicit: boolean; env: NodeJS.ProcessEnv; loadedKeys: string[] }> {
  if (options.envFile) {
    const loaded = await loadEnvFile(options.envFile, baseEnv);
    return { ...loaded, explicit: true };
  }
  const dataDir = resolveEffectiveDataDir(options.dataDir, baseEnv);
  const candidate = defaultEnvFilePath(dataDir);
  try {
    await access(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return { explicit: false, env: { ...baseEnv }, loadedKeys: [] };
    }
    throw new Error(`无法读取环境文件 ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const loaded = await loadEnvFile(candidate, baseEnv);
  return { ...loaded, explicit: false };
}

/** 将环境文件中未在当前进程设置的键注入 process.env（供底层 SDK 如 ModelRuntime 读取）。 */
export async function applyEnvFileToProcess(filePath: string): Promise<{ path: string; loadedKeys: string[] }> {
  const loaded = await loadEnvFile(filePath, process.env);
  for (const key of loaded.loadedKeys) {
    process.env[key] = loaded.env[key];
  }
  return { path: loaded.path, loadedKeys: loaded.loadedKeys };
}

/** 自动加载显式 --env-file 或存在的默认 {dataDir}/config/daemon.env 到 process.env。 */
export async function applyEffectiveEnvToProcess(
  options: { dataDir?: string; envFile?: string },
): Promise<{ path?: string; explicit: boolean; loadedKeys: string[] }> {
  const loaded = await loadEffectiveEnv(options, process.env);
  for (const key of loaded.loadedKeys) {
    process.env[key] = loaded.env[key];
  }
  return { path: loaded.path, explicit: loaded.explicit, loadedKeys: loaded.loadedKeys };
}

/**
 * 原子更新环境文件（0600 权限）：原地更新已有键、追加新键、保留无关注释与自定义变量。
 */
export async function upsertEnvFile(filePath: string, updates: Record<string, string>): Promise<string> {
  const resolved = resolve(filePath);
  for (const key of Object.keys(updates)) {
    if (!KEY_PATTERN.test(key)) throw new Error(`环境变量名无效: ${key}`);
  }
  let existing = "";
  try {
    existing = await readFile(resolved, "utf-8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error(`无法读取环境文件 ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (existing) parseEnvFile(existing);

  const updatedKeys = new Set(Object.keys(updates));
  const remaining = new Map(Object.entries(updates));
  const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const nextLines: string[] = [];
  for (const line of lines) {
    const key = lineKey(line);
    if (key && updatedKeys.has(key)) {
      if (remaining.has(key)) {
        const value = remaining.get(key)!;
        remaining.delete(key);
        nextLines.push(`${key}=${formatEnvValue(value)}`);
      }
      // 丢弃同名重复行，避免后面的旧值覆盖刚刚写入的新值
      continue;
    }
    nextLines.push(line);
  }

  for (const [key, value] of remaining) {
    nextLines.push(`${key}=${formatEnvValue(value)}`);
  }

  await mkdir(dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${randomUUID()}.tmp`;
  const body = nextLines.length > 0 ? `${nextLines.join("\n")}\n` : "";
  try {
    await writeFile(tmp, body, { encoding: "utf-8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, resolved);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return resolved;
}

/** 从环境文件中原子删除指定键（保留注释与其他键），返回实际移除的键列表。 */
export async function removeEnvFileKeys(filePath: string, keys: string[]): Promise<string[]> {
  const resolved = resolve(filePath);
  const targets = new Set(keys);
  let existing: string;
  try {
    existing = await readFile(resolved, "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw new Error(`无法读取环境文件 ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
  }
  parseEnvFile(existing);

  const removed: string[] = [];
  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const kept = lines.filter((line) => {
    const key = lineKey(line);
    if (key && targets.has(key)) {
      if (!removed.includes(key)) removed.push(key);
      return false;
    }
    return true;
  });

  if (removed.length === 0) return [];
  const tmp = `${resolved}.${randomUUID()}.tmp`;
  const body = kept.length > 0 ? `${kept.join("\n")}\n` : "";
  try {
    await writeFile(tmp, body, { encoding: "utf-8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, resolved);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return removed;
}
