import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseDoubleQuoted(raw: string): string {
  let result = "";
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === "\\" && i + 1 < raw.length) {
      const next = raw[++i]!;
      if (next === "n") result += "\n";
      else if (next === "r") result += "\r";
      else if (next === "t") result += "\t";
      else result += next;
      continue;
    }
    result += char;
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
    if (rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'")) {
      value = rawValue.slice(1, -1);
    } else if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      value = parseDoubleQuoted(rawValue.slice(1, -1));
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

/** 将环境文件中未在当前进程设置的键注入 process.env（供底层 SDK 如 ModelRuntime 读取）。 */
export async function applyEnvFileToProcess(filePath: string): Promise<{ path: string; loadedKeys: string[] }> {
  const loaded = await loadEnvFile(filePath, process.env);
  for (const key of loaded.loadedKeys) {
    process.env[key] = loaded.env[key];
  }
  return { path: loaded.path, loadedKeys: loaded.loadedKeys };
}
