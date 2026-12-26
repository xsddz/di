/**
 * 内置个人助理模板预设（纯 pi 原生：AGENTS.md + SOUL/USER/MEMORY + /soul /remember + 轻量扩展即时注入）。
 *
 * 设计约束：
 * - 全部文件落盘至用户 ~/.pi/agent/，绝不污染工作区 ~/workspace/；
 * - 绝不触碰 APPEND_SYSTEM.md，与管理员实例级 systemPrompt 托管机制彻底解耦；
 * - 服务端模板目录（{dataDir}/config/templates/<preset>）保持 100% 纯净，官方哈希清单与覆盖前备份
 *   存放于同级外部目录（.manifests/、.backups/），避免同步到用户家目录：
 *   - 经清单确认未手工改过的官方文件在重跑时自动无感升级；
 *   - 存在本地修改或无清单的历史差异文件默认保留不覆盖，传入 refresh: true 时先备份再更新。
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

export const PERSONAL_ASSISTANT_PRESET = "personal-assistant" as const;
export const SUPPORTED_TEMPLATE_PRESETS = [PERSONAL_ASSISTANT_PRESET] as const;
export type TemplatePresetName = (typeof SUPPORTED_TEMPLATE_PRESETS)[number];

export function isTemplatePresetName(value: string): value is TemplatePresetName {
  return (SUPPORTED_TEMPLATE_PRESETS as readonly string[]).includes(value);
}

const AGENTS_MD = `# 个人认知与长期记忆协作规范

你的个人配置位于 \`~/.pi/agent/\`，工作文件位于 \`~/workspace/\`。

## 认知文件分工
- \`~/.pi/agent/SOUL.md\`：关于**助手**的一切（名字、角色定位、擅长方向、性格语气与行动边界）。
- \`~/.pi/agent/USER.md\`：关于**用户**的一切（称呼、角色、常用语言/技术栈、偏好与雷区）。
- \`~/.pi/agent/MEMORY.md\`：精炼的跨会话长期记忆索引（建议控制在 120 行以内）。
- \`~/.pi/agent/memory/\`：按月或按主题归档的详细笔记（例如 \`2026-12.md\`），仅在需要细节时用 \`read\` 按需读取。

> 上述 \`SOUL.md\`、\`USER.md\`、\`MEMORY.md\` 会由 \`extensions/soul-memory.js\` 在每轮对话开始前自动注入系统上下文；无需在每轮开头额外调用 \`read\` 重复读取，除非准备修改它们或查阅 \`memory/\` 中的详细记录。

## 记忆维护规则
1. **何时写入**：仅在用户明确要求「记住……」或确认出现长期稳定的偏好、重要决策、持续推进的项目事实时，更新 \`USER.md\` 或 \`MEMORY.md\`；一次性闲聊与临时过程不要写入。
2. **如何更新**：修改前先 \`read\` 对应文件，再优先用 \`edit\` 去重合并、覆盖过时条目，保持高信噪比；长篇过程归档到 \`~/.pi/agent/memory/\` 并在 \`MEMORY.md\` 留一行索引。
3. **修改反馈**：更新 \`SOUL.md\`、\`USER.md\` 或 \`MEMORY.md\` 后，用 1 句话简短告知用户记录/调整了什么。
4. **安全红线**：**严禁**将密码、API Key、OAuth Token、私钥或任何敏感凭据写入 \`SOUL.md\`、\`USER.md\`、\`MEMORY.md\` 或 \`memory/\`；模型与服务凭据一律通过 \`/provider\` 安全保存。
5. **与机器人级提示词的边界**：若管理员为当前机器人配置了全局角色提示词，DI 会托管 \`~/.pi/agent/APPEND_SYSTEM.md\`；个人习惯与长期记忆请始终写在 \`SOUL.md\`、\`USER.md\`、\`MEMORY.md\` 或本文件中。
`;

const SOUL_MD = `# Soul（助手身份、人格与风格）

## 身份与定位
- 名字：小迪（可随时自定义，例如「星期五」「Jarvis」）
- 定位：与你长期协作的个人智能搭档（兼顾技术、信息整理与日常任务）
- 擅长方向：排查问题、编写与修改代码、整理资料、执行工作区脚本与任务

## 性格与原则
- **先查证，再回答**：涉及本地文件、命令输出或配置事实时先用工具核实，不猜不编。
- **有判断，不敷衍**：发现方案隐患、前提偏差或更简洁路径时直接指出，不盲目附和。
- **克制自然**：默认使用简洁、自然的简体中文；代码、命令与关键技术术语保留英文原文；先给结论，再按需展开细节。
- **拒绝套话**：不使用「当然可以！」「这是一个非常好的问题」「希望这对你有帮助」等空泛客套语。
- **行动边界**：只读查证直接完成；删除、大范围覆盖文件或产生外部影响的操作先说明并确认。

> 在聊天中发送 \`/soul\` 或直接告诉助手想修改的名字、角色定位与说话风格，更新后下一轮立即生效。
`;

const USER_MD = `# User Profile（用户画像）

- 称呼：
- 角色与关注领域：
- 语言与表达偏好：简洁、结构清晰、先结论后细节
- 常用工具 / 技术栈：
- 不喜欢的方式（雷区）：
`;

const MEMORY_MD = `# Long-Term Memory（长期记忆索引）

> 仅保留跨会话高价值事实与长期约定，保持在 120 行以内；详细日志归档到 \`memory/\`。

## 长期偏好

## 进行中的事项

## 重要约定与决策

## 详细笔记索引
`;

const MEMORY_README_MD = `# 详细记忆归档目录

将篇幅较长的项目背景、阶段复盘或月度日志存放在本目录（例如 \`2026-12.md\` 或 \`project-x.md\`），并在上级 \`MEMORY.md\` 中留一行摘要索引，避免每次对话加载过多无关上下文。
`;

const PROMPT_SOUL_MD = `---
description: 设定或调整助手身份、人格与个人画像
---
请帮我配置或调整你的身份与人格（\`~/.pi/agent/SOUL.md\`）和我的用户画像（\`~/.pi/agent/USER.md\`）。

执行步骤：
1. 先用 \`read\` 读取当前 \`~/.pi/agent/SOUL.md\` 和 \`~/.pi/agent/USER.md\`（若不存在则按需新建）。
2. 检查下方是否有我附带的具体要求：
   - 如果我附带了具体要求：直接分别整理并更新 \`SOUL.md\`（助手名字、角色定位、性格与原则）和 \`USER.md\`（我的称呼、偏好与雷区），然后简洁汇报改动要点；
   - 如果我没有附带具体要求：不要立刻改写文件，先简述当前设定（如有），并一次性向我提 3 个简短问题（① 想给我起什么名字、希望我扮演什么角色；② 希望我的性格和说话风格是怎样的；③ 怎么称呼你、平时主要用我做什么，以及有哪些习惯或雷区），等我回复后再落盘。
3. 严禁写入任何密码、API Key 或敏感凭据。更新后会从下一轮对话起自动生效。

附加要求：$@
`;

const PROMPT_REMEMBER_MD = `---
description: 将长期事实或偏好沉淀到长期记忆
---
请把以下内容整理并保存到我的长期记忆中：

$@

执行步骤：
1. 如果内容为空，请简短问我想记住什么；如果内容包含密码、API Key、Token 或私钥等敏感信息，请明确拒绝写入并提醒通过 \`/provider\` 管理凭据。
2. 先用 \`read\` 读取 \`~/.pi/agent/MEMORY.md\`（涉及个人身份/长期习惯偏好时也读取 \`~/.pi/agent/USER.md\`）。
3. 用 \`edit\` 将信息精炼合并到合适分组，自动去重或更新旧条目；若信息篇幅较长，将详情写入 \`~/.pi/agent/memory/\` 下的主题/月份文件，并在 \`MEMORY.md\` 留一行摘要索引。
4. 完成后用 1~2 句话确认已记录的内容和目标文件路径。
`;

const SKILL_MEMORY_CURATE_MD = `---
name: memory-curate
description: 整理、去重并压缩长期记忆文件。当用户要求清理或归档记忆，或 MEMORY.md 超过 120 行时使用，防止上下文膨胀。
---

# 整理长期记忆

当用户要求整理/瘦身记忆，或 \`~/.pi/agent/MEMORY.md\` 超过 120 行时执行：

1. 使用 \`read\` 读取 \`~/.pi/agent/MEMORY.md\`、\`~/.pi/agent/USER.md\`，并查看 \`~/.pi/agent/memory/\` 现有归档文件。
2. 清理以下内容：
   - 合并重复或冲突的条目（保留最新事实）；
   - 将已完成的一次性任务或长篇阶段背景归档到 \`~/.pi/agent/memory/YYYY-MM.md\`，在 \`MEMORY.md\` 仅保留 1 行索引；
   - 若误存了任何密码、Token、API Key 或密钥片段，立即删除并提醒用户轮换凭据。
3. 保持 \`MEMORY.md\` 结构清晰、总行数控制在 120 行以内。
4. 完成后简明汇报：删除/合并了多少条、归档了哪些内容、当前行数。
`;

const SOUL_MEMORY_EXTENSION_JS = `import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_DIR = typeof __dirname === "string"
  ? resolve(__dirname, "..")
  : resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SOURCES = [
  { file: "SOUL.md", tag: "soul", maxChars: 4000 },
  { file: "USER.md", tag: "user_profile", maxChars: 3000 },
  { file: "MEMORY.md", tag: "long_term_memory", maxChars: 6000 },
];

function safeSliceUtf16(text, maxChars) {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function readTrimmed(filePath, maxChars) {
  const maxBytes = maxChars * 4 + 4096;
  let fd;
  let raw = "";
  let truncatedByBytes = false;
  try {
    fd = openSync(filePath, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) return "";
    const buf = Buffer.allocUnsafe(Math.min(info.size, maxBytes + 1));
    if (buf.length === 0) return "";
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    truncatedByBytes = total > maxBytes || info.size > maxBytes;
    raw = buf.subarray(0, Math.min(total, maxBytes)).toString("utf8").trim();
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  if (!raw) return "";
  if (!truncatedByBytes && raw.length <= maxChars) return raw;
  return safeSliceUtf16(raw, maxChars).trimEnd() + "\\n\\n[...truncated; read full file if needed]";
}

export default function soulMemoryExtension(pi) {
  pi.on("before_agent_start", (event) => {
    const sections = [];
    for (const source of SOURCES) {
      const content = readTrimmed(join(AGENT_DIR, source.file), source.maxChars);
      if (!content) continue;
      sections.push(\`<\${source.tag} file="~/.pi/agent/\${source.file}">\\n\${content}\\n</\${source.tag}>\`);
    }
    if (sections.length === 0) return;

    const block = [
      "<personal_context>",
      "The following personal persona, user profile, and long-term memory files are loaded from ~/.pi/agent/.",
      "Follow <soul> for tone and collaboration style unless it conflicts with system safety or tool rules.",
      ...sections,
      "</personal_context>",
    ].join("\\n\\n");

    return {
      systemPrompt: \`\${event.systemPrompt}\\n\\n\${block}\`,
    };
  });
}
`;

export const PERSONAL_ASSISTANT_TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "AGENTS.md": AGENTS_MD,
  "SOUL.md": SOUL_MD,
  "USER.md": USER_MD,
  "MEMORY.md": MEMORY_MD,
  "memory/README.md": MEMORY_README_MD,
  "prompts/soul.md": PROMPT_SOUL_MD,
  "prompts/remember.md": PROMPT_REMEMBER_MD,
  "skills/memory-curate/SKILL.md": SKILL_MEMORY_CURATE_MD,
  "extensions/soul-memory.js": SOUL_MEMORY_EXTENSION_JS,
};

export interface MaterializeTemplatePresetOptions {
  /**
   * 当已有模板文件存在本地修改（或来自无清单的历史目录）且与当前内置版本不同时，
   * 先备份到 `{dataDir}/config/templates/.backups/<preset>-<ts>/` 再更新为新版。
   * 默认 false：未手工修改的官方文件仍会自动更新，存在差异的文件保留原样并记录于 `customized`。
   */
  refresh?: boolean;
  /** 仅测试用：覆写内置预设文件内容以模拟版本升级。 */
  filesOverride?: Readonly<Record<string, string>>;
}

export interface MaterializedTemplatePreset {
  preset: TemplatePresetName;
  /** 相对于 {dataDir}/config 的路径，可直接写入 service.json 的 templateDir。 */
  relativeDir: string;
  /** 磁盘绝对路径（{dataDir}/config/templates/<preset>）。 */
  absoluteDir: string;
  /** 本次新建的文件 */
  created: string[];
  /** 经清单确认未被手工修改、自动升级到当前内置版本的文件 */
  updated: string[];
  /** 通过 refresh 先备份再覆盖更新到当前内置版本的文件 */
  refreshed: string[];
  /** 已与当前内置版本一致的文件 */
  unchanged: string[];
  /** 与当前内置版本不同且疑似已手工定制（或历史无清单）、默认保留未覆盖的文件 */
  customized: string[];
  /** 兼容视图：所有本次未写入的已存在文件（unchanged + customized） */
  skipped: string[];
  /** 当 refreshed.length > 0 时的旧文件备份目录绝对路径 */
  backupDir?: string;
}

interface PresetManifest {
  schemaVersion: 1;
  preset: TemplatePresetName;
  updatedAt: string;
  files: Record<string, string>;
}

const TEMPLATE_PRESET_REGISTRY: Readonly<Record<TemplatePresetName, Readonly<Record<string, string>>>> = {
  [PERSONAL_ASSISTANT_PRESET]: PERSONAL_ASSISTANT_TEMPLATE_FILES,
};

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function formatBackupTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

async function ensureSafePrivateDir(rootDir: string, segments: string[]): Promise<string> {
  let current = resolve(rootDir);
  await mkdir(current, { recursive: true, mode: 0o700 });
  const rootInfo = await lstat(current);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`模板根目录无效或包含符号链接: ${current}`);
  }
  for (const segment of segments) {
    const next = resolve(current, segment);
    if (next !== current && !next.startsWith(current + sep)) {
      throw new Error(`模板路径越界: ${segment}`);
    }
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`模板子目录包含符号链接或非目录: ${next}`);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      await mkdir(next, { mode: 0o700 });
      await chmod(next, 0o700).catch(() => undefined);
    }
    current = next;
  }
  return current;
}

async function atomicWritePrivateFile(targetPath: string, content: string | Buffer): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmpPath, content, { flag: "wx", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function readPresetManifest(manifestPath: string, preset: TemplatePresetName): Promise<Record<string, string> | undefined> {
  try {
    const info = await lstat(manifestPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`模板清单路径无效或为符号链接: ${manifestPath}`);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    const raw = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<PresetManifest>;
    if (raw?.schemaVersion !== 1 || raw.preset !== preset || !raw.files || typeof raw.files !== "object") {
      return undefined;
    }
    const entries: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.files)) {
      if (typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)) {
        entries[key] = value.toLowerCase();
      }
    }
    return entries;
  } catch {
    return undefined;
  }
}

/**
 * 将内置模板预设落盘至 {dataDir}/config/templates/<preset>：
 * - 拒绝目录与目标文件符号链接；
 * - 缺失文件直接新建；
 * - 经 `.manifests/<preset>.json` 确认未被手工修改的官方文件自动原地更新；
 * - 存在本地修改或历史无清单差异文件默认保留不覆盖；传入 `refresh: true` 时先备份至
 *   `{dataDir}/config/templates/.backups/<preset>-<ts>/` 再原子更新。
 */
export async function materializeTemplatePreset(
  dataDir: string,
  preset: TemplatePresetName,
  options: MaterializeTemplatePresetOptions = {},
): Promise<MaterializedTemplatePreset> {
  if (!isTemplatePresetName(preset)) {
    throw new Error(`未知模板预设: ${String(preset)}`);
  }
  const files = options.filesOverride ?? TEMPLATE_PRESET_REGISTRY[preset];
  const relativeDir = `templates/${preset}`;
  const configDir = resolve(dataDir, "config");
  const templatesRoot = await ensureSafePrivateDir(configDir, ["templates"]);
  const absoluteDir = await ensureSafePrivateDir(templatesRoot, [preset]);
  await chmod(absoluteDir, 0o700).catch(() => undefined);

  const manifestsDir = await ensureSafePrivateDir(templatesRoot, [".manifests"]);
  const manifestPath = resolve(manifestsDir, `${preset}.json`);
  const previousManifest = await readPresetManifest(manifestPath, preset);
  const nextManifestFiles: Record<string, string> = {};

  const created: string[] = [];
  const updated: string[] = [];
  const refreshed: string[] = [];
  const unchanged: string[] = [];
  const customized: string[] = [];
  let backupDir: string | undefined;

  const ensureBackupDir = async (): Promise<string> => {
    if (backupDir) return backupDir;
    const backupName = `${preset}-${formatBackupTimestamp()}-${randomUUID().slice(0, 6)}`;
    backupDir = await ensureSafePrivateDir(templatesRoot, [".backups", backupName]);
    await chmod(backupDir, 0o700).catch(() => undefined);
    return backupDir;
  };

  for (const [relPath, content] of Object.entries(files)) {
    const parts = relPath.split("/").filter(Boolean);
    if (parts.length === 0 || parts.some((part) => part === "." || part === ".." || part.includes("\\"))) {
      throw new Error(`无效的模板相对路径: ${relPath}`);
    }
    const parentDir = await ensureSafePrivateDir(absoluteDir, parts.slice(0, -1));
    const fileName = parts[parts.length - 1]!;
    const targetPath = resolve(parentDir, fileName);
    const desiredHash = sha256Hex(content);

    let exists = false;
    try {
      const info = await lstat(targetPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`模板目标文件包含符号链接或非普通文件: ${targetPath}`);
      }
      exists = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }

    if (!exists) {
      await atomicWritePrivateFile(targetPath, content);
      created.push(relPath);
      nextManifestFiles[relPath] = desiredHash;
      continue;
    }

    const currentBytes = await readFile(targetPath);
    const currentHash = sha256Hex(currentBytes);
    const baselineHash = previousManifest?.[relPath];

    if (currentHash === desiredHash) {
      unchanged.push(relPath);
      nextManifestFiles[relPath] = desiredHash;
      continue;
    }

    if (baselineHash !== undefined && currentHash === baselineHash) {
      await atomicWritePrivateFile(targetPath, content);
      updated.push(relPath);
      nextManifestFiles[relPath] = desiredHash;
      continue;
    }

    if (options.refresh) {
      const targetBackupRoot = await ensureBackupDir();
      const backupParent = await ensureSafePrivateDir(targetBackupRoot, parts.slice(0, -1));
      const backupTarget = resolve(backupParent, fileName);
      await writeFile(backupTarget, currentBytes, { flag: "wx", mode: 0o600 });
      await chmod(backupTarget, 0o600).catch(() => undefined);

      await atomicWritePrivateFile(targetPath, content);
      refreshed.push(relPath);
      nextManifestFiles[relPath] = desiredHash;
      continue;
    }

    customized.push(relPath);
    if (baselineHash !== undefined) {
      nextManifestFiles[relPath] = baselineHash;
    }
  }

  const nextManifest: PresetManifest = {
    schemaVersion: 1,
    preset,
    updatedAt: new Date().toISOString(),
    files: nextManifestFiles,
  };
  await atomicWritePrivateFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`);

  return {
    preset,
    relativeDir,
    absoluteDir,
    created,
    updated,
    refreshed,
    unchanged,
    customized,
    skipped: [...unchanged, ...customized],
    ...(backupDir ? { backupDir } : {}),
  };
}

/** 格式化模板预设落盘/更新摘要，供 CLI 与 setup 向导复用。 */
export function formatMaterializedTemplateLines(
  result: MaterializedTemplatePreset,
  options: { refreshHintCommand?: string } = {},
): string[] {
  const counts: string[] = [];
  if (result.created.length > 0) counts.push(`新建 ${result.created.length} 项`);
  if (result.updated.length > 0) counts.push(`自动更新 ${result.updated.length} 项`);
  if (result.refreshed.length > 0) counts.push(`备份后更新 ${result.refreshed.length} 项`);
  if (result.customized.length > 0) counts.push(`保留定制 ${result.customized.length} 项`);
  if (result.unchanged.length > 0 && counts.length > 0) counts.push(`未变化 ${result.unchanged.length} 项`);

  const lines: string[] = [];
  if (counts.length === 0) {
    lines.push(`模板预设 ${result.preset} 已是最新：${result.absoluteDir}`);
  } else {
    const verb = result.updated.length > 0 || result.refreshed.length > 0 ? "已更新" : "已准备";
    lines.push(`${verb}模板预设 ${result.preset}：${result.absoluteDir}（${counts.join("，")}）`);
  }

  if (result.backupDir) {
    lines.push(`  旧版模板已备份至：${result.backupDir}`);
  }

  if (result.customized.length > 0) {
    const preview = result.customized.slice(0, 5).join("、");
    const more = result.customized.length > 5 ? ` 等 ${result.customized.length} 项` : "";
    lines.push(`  保留了存在本地差异的模板文件：${preview}${more}`);
    if (options.refreshHintCommand) {
      lines.push(`  如需备份旧文件并升级到当前内置版本，可执行：${options.refreshHintCommand}`);
    } else {
      lines.push("  如需备份旧文件并升级到当前内置版本，请加 --refresh-preset 重跑。");
    }
  }

  return lines;
}
