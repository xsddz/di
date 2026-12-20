/**
 * UserSpace：用户家目录生命周期管理。
 *
 * 家目录即用户的世界范围（详见 docs/architecture.md）：
 * - /{dataDir}/homes/{userId}/.pi/agent/   pi 配置、会话、认证
 * - /{dataDir}/homes/{userId}/workspace/   对话中文件操作的默认 cwd
 */
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { ChannelInstanceProfile, ConversationScope } from "../../ports/platform/types.js";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const AGENT_SUBDIRS = ["sessions", "skills", "extensions", "prompts", "themes"];
const MAX_OUTGOING_FILE_BYTES = 20 * 1024 * 1024;
const MAX_LISTED_FILES = 100;
const MANAGED_SYSTEM_PROMPT_MARKER = "<!-- di:managed-instance-system-prompt -->\n";
const MAX_TEMPLATE_FILES = 200;

export interface WorkspaceFileEntry {
  relativePath: string;
  size: number;
  modified: Date;
}

export interface WorkspaceFileContent {
  path: string;
  relativePath: string;
  size: number;
  data: Buffer;
}

/**
 * 可选的用户家目录 I/O 驱动。
 * 在 Linux os-user 隔离模式下由降权 Worker 进程实现，避免控制面以 root 读写用户家目录。
 */
export interface UserSpaceDriver {
  ensureHome(userId: string): Promise<void>;
  applyInstanceProfile(userId: string, profile?: ChannelInstanceProfile): Promise<void>;
  writeInboxFile(userId: string, filename: string, data: Buffer): Promise<string>;
  listWorkspaceFiles(userId: string): Promise<WorkspaceFileEntry[]>;
  readWorkspaceFile(userId: string, relativePath: string): Promise<WorkspaceFileContent>;
}

export interface UserSpaceOptions {
  /** 可选：自定义某内部用户的家目录绝对路径（例如 Linux /home/di_<shortId>）。 */
  resolveHomeDir?: (userId: string) => string | undefined;
  /** 可选：将用户家目录 I/O 委托给外部驱动（如降权 Worker）。 */
  driver?: UserSpaceDriver;
}

export class UserSpace {
  private resolveHomeDir?: (userId: string) => string | undefined;
  private driver?: UserSpaceDriver;

  constructor(private readonly dataDir: string, options: UserSpaceOptions = {}) {
    this.resolveHomeDir = options.resolveHomeDir;
    this.driver = options.driver;
  }

  setHomeResolver(resolver: ((userId: string) => string | undefined) | undefined): void {
    this.resolveHomeDir = resolver;
  }

  setDriver(driver: UserSpaceDriver | undefined): void {
    this.driver = driver;
  }

  home(userId: string): string {
    const custom = this.resolveHomeDir?.(userId);
    if (custom) return resolve(custom);
    return resolve(this.dataDir, "homes", userId);
  }

  agentDir(userId: string): string {
    return resolve(this.home(userId), ".pi", "agent");
  }

  workspace(userId: string): string {
    return resolve(this.home(userId), "workspace");
  }

  inbox(userId: string): string {
    return resolve(this.workspace(userId), "inbox");
  }

  sessionsDir(userId: string, scope?: ConversationScope): string {
    if (!scope) return resolve(this.agentDir(userId), "sessions");
    const digest = createHash("sha256").update(`${scope.kind}\0${scope.id}`).digest("hex").slice(0, 24);
    return resolve(this.agentDir(userId), "sessions", "scopes", `${scope.kind}-${digest}`);
  }

  userModelsPath(userId: string): string {
    return resolve(this.agentDir(userId), "models.json");
  }

  mergedModelsPath(userId: string): string {
    return resolve(this.agentDir(userId), "models.merged.json");
  }

  userAuthPath(userId: string): string {
    return resolve(this.agentDir(userId), "auth.json");
  }

  globalDir(): string {
    return resolve(this.dataDir, "config");
  }

  globalModelsPath(): string {
    return resolve(this.globalDir(), "models.json");
  }

  globalAuthPath(): string {
    return resolve(this.globalDir(), "auth.json");
  }

  /** 首次使用时创建家目录骨架 */
  async ensureHome(userId: string): Promise<void> {
    if (this.driver) {
      await this.driver.ensureHome(userId);
      return;
    }
    const agentDir = this.agentDir(userId);
    await mkdir(agentDir, { recursive: true });
    await Promise.all(AGENT_SUBDIRS.map((d) => mkdir(resolve(agentDir, d), { recursive: true })));
    await mkdir(this.workspace(userId), { recursive: true });
    await mkdir(this.inbox(userId), { recursive: true });
  }

  /** 将入站附件安全写入用户 workspace/inbox，返回写入后的完整路径。 */
  async writeInboxFile(userId: string, filename: string, data: Buffer): Promise<string> {
    if (this.driver) {
      return this.driver.writeInboxFile(userId, filename, data);
    }
    if (!filename || filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
      throw new Error("附件文件名无效。");
    }
    const inboxDir = this.inbox(userId);
    await mkdir(inboxDir, { recursive: true });
    const target = resolve(inboxDir, filename);
    if (!this.isInsideHome(userId, target)) {
      throw new Error("附件路径超出用户家目录。");
    }
    await writeFile(target, data, { flag: "wx" });
    return target;
  }

  /**
   * 应用接入实例角色模板到用户家目录：
   * - templateDir：仅复制目标尚不存在的普通文件（跳过符号链接，不覆盖用户自定义）；
   * - systemPrompt：以受管标记同步到 agentDir/APPEND_SYSTEM.md（不覆盖用户手工移除标记后的文件）；
   * - defaultTools：仅在用户 settings.json 尚未设置 defaultTools 时初始化。
   */
  async applyInstanceProfile(userId: string, profile?: ChannelInstanceProfile): Promise<void> {
    if (this.driver) {
      await this.driver.applyInstanceProfile(userId, profile);
      return;
    }
    const agentDir = this.agentDir(userId);
    const appendPromptPath = resolve(agentDir, "APPEND_SYSTEM.md");

    // 1. 同步受管 systemPrompt
    const promptBody = profile?.systemPrompt?.trim();
    let existingPrompt: string | undefined;
    try {
      existingPrompt = await readFile(appendPromptPath, "utf-8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }

    if (promptBody) {
      const desired = `${MANAGED_SYSTEM_PROMPT_MARKER}${promptBody}\n`;
      if (existingPrompt === undefined || existingPrompt.startsWith(MANAGED_SYSTEM_PROMPT_MARKER)) {
        if (existingPrompt !== desired) {
          const tmp = `${appendPromptPath}.${randomUUID()}.tmp`;
          await writeFile(tmp, desired, { encoding: "utf-8", mode: 0o600 });
          await chmod(tmp, 0o600).catch(() => undefined);
          await rename(tmp, appendPromptPath);
        }
      }
    } else if (existingPrompt !== undefined && existingPrompt.startsWith(MANAGED_SYSTEM_PROMPT_MARKER)) {
      await unlink(appendPromptPath).catch(() => undefined);
    }

    // 2. 初始化默认工具集（不覆盖用户已有的 defaultTools 配置）
    if (profile?.defaultTools && profile.defaultTools.length > 0) {
      const settingsPath = resolve(agentDir, "settings.json");
      let current: Record<string, unknown> = {};
      let parseFailed = false;
      try {
        const raw = await readFile(settingsPath, "utf-8");
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          current = parsed as Record<string, unknown>;
        } else {
          parseFailed = true;
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          parseFailed = true;
        }
      }
      if (!parseFailed && current.defaultTools === undefined) {
        const next = { ...current, defaultTools: [...new Set(profile.defaultTools)] };
        const tmp = `${settingsPath}.${randomUUID()}.tmp`;
        await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
        await chmod(tmp, 0o600).catch(() => undefined);
        await rename(tmp, settingsPath);
      }
    }

    // 3. 复制资源模板目录（不跟随符号链接、不覆盖用户已存在的文件）
    if (profile?.templateDir) {
      const templateRoot = resolve(profile.templateDir);
      let rootInfo;
      try {
        rootInfo = await stat(templateRoot);
      } catch {
        rootInfo = undefined;
      }
      if (rootInfo?.isDirectory()) {
        let copied = 0;
        const copyTree = async (srcDir: string, destDir: string): Promise<void> => {
          for (const entry of await readdir(srcDir, { withFileTypes: true })) {
            if (copied >= MAX_TEMPLATE_FILES) return;
            if (entry.isSymbolicLink()) continue;
            const srcPath = resolve(srcDir, entry.name);
            const destPath = resolve(destDir, entry.name);
            if (!this.isInsideHome(userId, destPath)) continue;
            if (entry.isDirectory()) {
              await mkdir(destPath, { recursive: true });
              await copyTree(srcPath, destPath);
            } else if (entry.isFile()) {
              try {
                await access(destPath);
              } catch {
                await mkdir(dirname(destPath), { recursive: true });
                await copyFile(srcPath, destPath);
                copied += 1;
              }
            }
          }
        };
        await copyTree(templateRoot, agentDir);
      }
    }
  }

  /** 列出工作区普通文件，不跟随符号链接，最近修改优先 */
  async listWorkspaceFiles(userId: string): Promise<WorkspaceFileEntry[]> {
    if (this.driver) {
      return this.driver.listWorkspaceFiles(userId);
    }
    const workspace = this.workspace(userId);
    const files: Array<{ relativePath: string; size: number; modified: Date }> = [];
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (files.length >= MAX_LISTED_FILES) return;
        const path = resolve(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(path);
        } else if (entry.isFile()) {
          const info = await stat(path);
          files.push({
            relativePath: relative(workspace, path).split(sep).join("/"),
            size: info.size,
            modified: info.mtime,
          });
        }
      }
    };
    await walk(workspace);
    return files.sort((a, b) => b.modified.getTime() - a.modified.getTime());
  }

  /** 安全解析工作区内的输出路径；拒绝绝对路径、越界和符号链接 */
  async resolveWorkspaceOutputPath(userId: string, relativePath: string): Promise<{
    path: string;
    relativePath: string;
  }> {
    if (!relativePath || isAbsolute(relativePath)) throw new Error("输出路径必须是工作区相对路径。");
    const workspace = await realpath(this.workspace(userId));
    const requested = resolve(workspace, relativePath);
    if (requested !== workspace && !requested.startsWith(workspace + sep)) {
      throw new Error("输出路径超出工作区。");
    }

    const parentParts = relative(workspace, dirname(requested)).split(sep).filter(Boolean);
    let cursor = workspace;
    for (const part of parentParts) {
      cursor = resolve(cursor, part);
      try {
        const info = await lstat(cursor);
        if (info.isSymbolicLink()) throw new Error("输出路径包含符号链接。");
        if (!info.isDirectory()) throw new Error("输出路径中的父级不是目录。");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        await mkdir(cursor);
      }
    }
    try {
      const info = await lstat(requested);
      if (info.isSymbolicLink()) throw new Error("输出文件是符号链接，禁止覆盖。");
      if (!info.isFile()) throw new Error("输出路径不是普通文件。");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return {
      path: requested,
      relativePath: relative(workspace, requested).split(sep).join("/"),
    };
  }

  /** 安全读取待发送或导入的文件：必须是工作区内非符号链接普通文件，且不超过 20 MiB */
  async readWorkspaceFile(userId: string, relativePath: string): Promise<WorkspaceFileContent> {
    if (this.driver) {
      return this.driver.readWorkspaceFile(userId, relativePath);
    }
    if (!relativePath || isAbsolute(relativePath)) throw new Error("文件路径必须是工作区相对路径。");
    const workspace = await realpath(this.workspace(userId));
    const requested = resolve(workspace, relativePath);
    if (requested !== workspace && !requested.startsWith(workspace + sep)) {
      throw new Error("文件路径超出工作区。");
    }
    const pathParts = relative(workspace, requested).split(sep).filter(Boolean);
    let cursor = workspace;
    for (const part of pathParts) {
      cursor = resolve(cursor, part);
      let info;
      try {
        info = await lstat(cursor);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          throw new Error(`工作区中找不到文件：${relativePath}`);
        }
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new Error("文件路径包含符号链接，禁止访问。");
      }
    }
    const actual = await realpath(requested);
    if (actual !== workspace && !actual.startsWith(workspace + sep)) {
      throw new Error("文件符号链接指向工作区外部，禁止发送。");
    }
    const info = await stat(actual);
    if (!info.isFile()) throw new Error("只能发送普通文件。");
    if (info.size > MAX_OUTGOING_FILE_BYTES) throw new Error("文件超过 20 MiB 发送限制。");
    return {
      path: actual,
      relativePath: relative(workspace, actual).split(sep).join("/"),
      size: info.size,
      data: await readFile(actual),
    };
  }

  /**
   * 路径安全校验：解析后的绝对路径必须位于该用户家目录内。
   * 这是「家目录即世界」的强制边界（read/edit/write 工具层）。
   */
  isInsideHome(userId: string, target: string): boolean {
    const home = this.home(userId);
    const abs = isAbsolute(target) ? resolve(target) : resolve(home, target);
    return abs === home || abs.startsWith(home + sep);
  }
}
