/**
 * UserSpace：用户家目录生命周期管理。
 *
 * 家目录即用户的世界范围（详见 docs/architecture.md）：
 * - /{dataDir}/homes/{userId}/.pi/agent/   pi 配置、会话、认证
 * - /{dataDir}/homes/{userId}/workspace/   对话中文件操作的默认 cwd
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { ChannelInstanceProfile, ConversationScope } from "../../ports/platform/types.js";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const AGENT_SUBDIRS = ["sessions", "skills", "extensions", "prompts", "themes"];
const MAX_OUTGOING_FILE_BYTES = 20 * 1024 * 1024;
const MAX_LISTED_FILES = 100;
const MAX_SCANNED_FILES = 5_000;
const MAX_PROFILE_CACHE_ENTRIES = 2_000;
const MANAGED_SYSTEM_PROMPT_MARKER = "<!-- di:managed-instance-system-prompt -->\n";
const MAX_TEMPLATE_FILES = 200;
const MAX_TEMPLATE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEMPLATE_TOTAL_BYTES = 10 * 1024 * 1024;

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

export interface TemplateFilePayload {
  relativePath: string;
  dataBase64: string;
}

export interface ListWorkspaceFilesOptions {
  /** 可选后缀过滤（不区分大小写，例如 ".jsonl"），在截断前生效避免遗漏文件。 */
  suffix?: string;
}

/**
 * 可选的用户家目录 I/O 驱动。
 * 在 Linux os-user 隔离模式下由降权 Worker 进程实现，避免控制面以 root 读写用户家目录。
 */
export interface UserSpaceDriver {
  ensureHome(userId: string): Promise<void>;
  applyInstanceProfile(
    userId: string,
    profile?: ChannelInstanceProfile,
    templateFiles?: TemplateFilePayload[],
  ): Promise<void>;
  writeInboxFile(userId: string, filename: string, data: Buffer): Promise<string>;
  listWorkspaceFiles(userId: string, options?: ListWorkspaceFilesOptions): Promise<WorkspaceFileEntry[]>;
  readWorkspaceFile(userId: string, relativePath: string): Promise<WorkspaceFileContent>;
  resolveWorkspaceOutputPath(
    userId: string,
    relativePath: string,
  ): Promise<{ path: string; relativePath: string }>;
  writeWorkspaceFile?(
    userId: string,
    relativePath: string,
    data: Buffer,
  ): Promise<{ path: string; relativePath: string; size: number }>;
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
  private readonly appliedProfileCache = new Map<string, string>();

  constructor(private readonly dataDir: string, options: UserSpaceOptions = {}) {
    this.resolveHomeDir = options.resolveHomeDir;
    this.driver = options.driver;
  }

  /** 使某用户的实例模板应用缓存失效（如目录重建或配置重载后）。 */
  invalidateProfileCache(userId?: string): void {
    if (userId) this.appliedProfileCache.delete(userId);
    else this.appliedProfileCache.clear();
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

  /** 校验用户家目录本身非符号链接并返回规范路径。 */
  private async resolveSafeHomeDir(userId: string, createIfMissing = false): Promise<string | undefined> {
    const homeDir = this.home(userId);
    if (createIfMissing) {
      await mkdir(homeDir, { recursive: true });
    }
    let homeInfo;
    try {
      homeInfo = await lstat(homeDir);
    } catch (error) {
      if (!createIfMissing && error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      throw new Error("用户家目录无效或包含符号链接。");
    }
    return realpath(homeDir);
  }

  /** 首次使用时创建家目录骨架（拒绝家目录或子目录符号链接逃逸） */
  async ensureHome(userId: string): Promise<void> {
    if (this.driver) {
      await this.driver.ensureHome(userId);
      return;
    }
    const homeReal = (await this.resolveSafeHomeDir(userId, true))!;
    const agentDir = await this.ensureSafeSubdir(homeReal, [".pi", "agent"]);
    await Promise.all(AGENT_SUBDIRS.map((d) => this.ensureSafeSubdir(agentDir, [d])));
    await this.ensureSafeSubdir(homeReal, ["workspace", "inbox"]);
  }

  /** 校验已有 workspace 目录本身非符号链接并返回规范路径（缺失时按 allowMissing 处理）。 */
  private async resolveSafeWorkspaceDir(userId: string, createIfMissing: boolean): Promise<string | undefined> {
    const homeReal = await this.resolveSafeHomeDir(userId, createIfMissing);
    if (!homeReal) return undefined;
    if (createIfMissing) {
      return this.ensureSafeSubdir(homeReal, ["workspace"]);
    }
    const workspacePath = resolve(homeReal, "workspace");
    try {
      const wsInfo = await lstat(workspacePath);
      if (wsInfo.isSymbolicLink()) {
        throw new Error("工作区目录是符号链接，禁止访问。");
      }
      if (!wsInfo.isDirectory()) {
        throw new Error("工作区路径不是目录。");
      }
      return workspacePath;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  /** 确保目录及其所有相对路径段均非符号链接且位于 rootReal 内。 */
  private async ensureSafeSubdir(rootReal: string, relativeParts: string[]): Promise<string> {
    let cursor = rootReal;
    for (const part of relativeParts) {
      cursor = resolve(cursor, part);
      if (cursor !== rootReal && !cursor.startsWith(rootReal + sep)) {
        throw new Error("目标路径超出允许目录边界。");
      }
      try {
        const info = await lstat(cursor);
        if (info.isSymbolicLink()) throw new Error("目标路径包含符号链接，禁止写入。");
        if (!info.isDirectory()) throw new Error("目标路径中的父级不是目录。");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        try {
          await mkdir(cursor);
        } catch (mkdirErr) {
          if (!(mkdirErr instanceof Error && "code" in mkdirErr && mkdirErr.code === "EEXIST")) throw mkdirErr;
          const info = await lstat(cursor);
          if (info.isSymbolicLink()) throw new Error("目标路径包含符号链接，禁止写入。");
          if (!info.isDirectory()) throw new Error("目标路径中的父级不是目录。");
        }
      }
    }
    return cursor;
  }

  /** 将入站附件安全写入用户 workspace/inbox，返回写入后的完整路径。 */
  async writeInboxFile(userId: string, filename: string, data: Buffer): Promise<string> {
    if (this.driver) {
      return this.driver.writeInboxFile(userId, filename, data);
    }
    if (!filename || filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
      throw new Error("附件文件名无效。");
    }
    const homeReal = (await this.resolveSafeHomeDir(userId, false))!;
    if (!homeReal) throw new Error("用户家目录不存在。");
    const inboxReal = await this.ensureSafeSubdir(homeReal, ["workspace", "inbox"]);
    const target = resolve(inboxReal, filename);
    if (target !== inboxReal && !target.startsWith(inboxReal + sep)) {
      throw new Error("附件路径超出用户家目录。");
    }
    await writeFile(target, data, { flag: "wx" });
    return target;
  }

  /** 轻量计算 templateDir 的 stat 指纹（不读文件内容），避免每条消息重复全量读盘/IPC 传输模板。 */
  private async computeTemplateDirFingerprint(templateDir: string): Promise<string> {
    const templateRoot = resolve(templateDir);
    let rootInfo;
    try {
      rootInfo = await lstat(templateRoot);
    } catch {
      return "missing";
    }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return "invalid";
    const entries: string[] = [];
    const walk = async (srcDir: string): Promise<void> => {
      for (const entry of await readdir(srcDir, { withFileTypes: true })) {
        if (entries.length >= MAX_TEMPLATE_FILES) return;
        if (entry.isSymbolicLink()) continue;
        const srcPath = resolve(srcDir, entry.name);
        if (entry.isDirectory()) {
          await walk(srcPath);
        } else if (entry.isFile()) {
          const info = await stat(srcPath).catch(() => undefined);
          if (!info || info.size > MAX_TEMPLATE_FILE_BYTES) continue;
          const rel = relative(templateRoot, srcPath).split(sep).join("/");
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
          entries.push(`${rel}:${info.size}:${info.mtimeMs}:${info.ino}`);
        }
      }
    };
    await walk(templateRoot).catch(() => undefined);
    entries.sort();
    return createHash("sha256").update(entries.join("\n")).digest("hex");
  }

  private async computeProfileFingerprint(
    profile?: ChannelInstanceProfile,
    preloadedTemplateFiles?: TemplateFilePayload[],
  ): Promise<string> {
    const templateSig = preloadedTemplateFiles
      ? createHash("sha256")
          .update(preloadedTemplateFiles.map((f) => `${f.relativePath}:${f.dataBase64.length}`).join("\n"))
          .digest("hex")
      : profile?.templateDir
        ? await this.computeTemplateDirFingerprint(profile.templateDir)
        : "none";
    return createHash("sha256")
      .update(
        JSON.stringify({
          systemPrompt: profile?.systemPrompt ?? "",
          defaultTools: profile?.defaultTools ?? [],
          templateDir: profile?.templateDir ?? "",
          templateSig,
        }),
      )
      .digest("hex");
  }

  private rememberAppliedProfile(userId: string, fingerprint: string): void {
    if (this.appliedProfileCache.size >= MAX_PROFILE_CACHE_ENTRIES && !this.appliedProfileCache.has(userId)) {
      const oldest = this.appliedProfileCache.keys().next().value as string | undefined;
      if (oldest) this.appliedProfileCache.delete(oldest);
    }
    this.appliedProfileCache.set(userId, fingerprint);
  }

  private async atomicWritePrivateFile(targetPath: string, content: string): Promise<void> {
    const tmp = `${targetPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, content, { encoding: "utf-8", mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, targetPath);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  /** 控制面采集模板文件（不跟随源目录软链），供 Worker 跨权限边界安全落地。 */
  private async collectTemplateFiles(templateDir: string): Promise<TemplateFilePayload[]> {
    const templateRoot = resolve(templateDir);
    let rootInfo;
    try {
      rootInfo = await lstat(templateRoot);
    } catch {
      return [];
    }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return [];
    const results: TemplateFilePayload[] = [];
    let totalBytes = 0;
    const walk = async (srcDir: string): Promise<void> => {
      for (const entry of await readdir(srcDir, { withFileTypes: true })) {
        if (results.length >= MAX_TEMPLATE_FILES) return;
        if (entry.isSymbolicLink()) continue;
        const srcPath = resolve(srcDir, entry.name);
        if (entry.isDirectory()) {
          await walk(srcPath);
        } else if (entry.isFile()) {
          const info = await stat(srcPath).catch(() => undefined);
          if (!info || info.size > MAX_TEMPLATE_FILE_BYTES) continue;
          if (totalBytes + info.size > MAX_TEMPLATE_TOTAL_BYTES) continue;
          const rel = relative(templateRoot, srcPath).split(sep).join("/");
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
          const data = await readFile(srcPath);
          totalBytes += data.length;
          results.push({ relativePath: rel, dataBase64: data.toString("base64") });
        }
      }
    };
    await walk(templateRoot).catch(() => undefined);
    return results;
  }

  /**
   * 应用接入实例角色模板到用户家目录：
   * - templateDir / templateFiles：仅复制目标尚不存在的普通文件（跳过源/目标符号链接，不覆盖用户自定义）；
   * - systemPrompt：以受管标记同步到 agentDir/APPEND_SYSTEM.md（不覆盖用户手工移除标记后的文件）；
   * - defaultTools：仅在用户 settings.json 尚未设置 defaultTools 时初始化。
   */
  async applyInstanceProfile(
    userId: string,
    profile?: ChannelInstanceProfile,
    preloadedTemplateFiles?: TemplateFilePayload[],
  ): Promise<void> {
    const fingerprint = await this.computeProfileFingerprint(profile, preloadedTemplateFiles);
    if (this.appliedProfileCache.get(userId) === fingerprint) {
      return;
    }
    if (this.driver) {
      const templateFiles = preloadedTemplateFiles ?? (
        profile?.templateDir ? await this.collectTemplateFiles(profile.templateDir) : undefined
      );
      await this.driver.applyInstanceProfile(userId, profile, templateFiles);
      this.rememberAppliedProfile(userId, fingerprint);
      return;
    }
    const homeReal = await this.resolveSafeHomeDir(userId, false);
    if (!homeReal) throw new Error("用户家目录不存在。");
    const agentDir = await this.ensureSafeSubdir(homeReal, [".pi", "agent"]);
    const appendPromptPath = resolve(agentDir, "APPEND_SYSTEM.md");

    // 1. 同步受管 systemPrompt（拒绝覆盖符号链接或非普通文件）
    const promptBody = profile?.systemPrompt?.trim();
    let existingPrompt: string | undefined;
    let promptBlocked = false;
    try {
      const info = await lstat(appendPromptPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        promptBlocked = true;
      } else {
        existingPrompt = await readFile(appendPromptPath, "utf-8");
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }

    if (!promptBlocked) {
      if (promptBody) {
        const desired = `${MANAGED_SYSTEM_PROMPT_MARKER}${promptBody}\n`;
        if (existingPrompt === undefined || existingPrompt.startsWith(MANAGED_SYSTEM_PROMPT_MARKER)) {
          if (existingPrompt !== desired) {
            await this.atomicWritePrivateFile(appendPromptPath, desired);
          }
        }
      } else if (existingPrompt !== undefined && existingPrompt.startsWith(MANAGED_SYSTEM_PROMPT_MARKER)) {
        await unlink(appendPromptPath).catch(() => undefined);
      }
    }

    // 2. 初始化默认工具集（不覆盖用户已有的 defaultTools 配置，拒绝符号链接或非普通文件）
    if (profile?.defaultTools && profile.defaultTools.length > 0) {
      const settingsPath = resolve(agentDir, "settings.json");
      let current: Record<string, unknown> = {};
      let parseFailed = false;
      try {
        const info = await lstat(settingsPath);
        if (info.isSymbolicLink() || !info.isFile()) {
          parseFailed = true;
        } else {
          const raw = await readFile(settingsPath, "utf-8");
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            current = parsed as Record<string, unknown>;
          } else {
            parseFailed = true;
          }
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          parseFailed = true;
        }
      }
      if (!parseFailed && current.defaultTools === undefined) {
        const next = { ...current, defaultTools: [...new Set(profile.defaultTools)] };
        await this.atomicWritePrivateFile(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
      }
    }

    // 3. 写入资源模板文件（优先使用控制面预采集合，否则本地读取；严格校验目标无符号链接且不覆盖）
    const templateFiles = preloadedTemplateFiles ?? (
      profile?.templateDir ? await this.collectTemplateFiles(profile.templateDir) : []
    );
    for (const item of templateFiles.slice(0, MAX_TEMPLATE_FILES)) {
      const parts = item.relativePath.split("/").filter(Boolean);
      if (parts.length === 0 || parts.some((part) => part === "." || part === ".." || part.includes("\\"))) continue;
      const parentParts = parts.slice(0, -1);
      const fileName = parts[parts.length - 1]!;
      let parentDir: string;
      try {
        parentDir = await this.ensureSafeSubdir(agentDir, parentParts);
      } catch {
        continue;
      }
      const destPath = resolve(parentDir, fileName);
      if (destPath !== agentDir && !destPath.startsWith(agentDir + sep)) continue;
      try {
        await lstat(destPath);
        // 目标已存在（包括悬空符号链接），绝不覆盖
        continue;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) continue;
      }
      try {
        await writeFile(destPath, Buffer.from(item.dataBase64, "base64"), { flag: "wx", mode: 0o600 });
      } catch {
        // 并发已创建或权限异常时跳过
      }
    }
    this.rememberAppliedProfile(userId, fingerprint);
  }

  /** 列出工作区普通文件，不跟随符号链接，最近修改优先 */
  async listWorkspaceFiles(userId: string, options?: ListWorkspaceFilesOptions): Promise<WorkspaceFileEntry[]> {
    if (this.driver) {
      return this.driver.listWorkspaceFiles(userId, options);
    }
    let workspace: string | undefined;
    try {
      workspace = await this.resolveSafeWorkspaceDir(userId, false);
    } catch {
      return [];
    }
    if (!workspace) return [];
    const suffixLower = options?.suffix?.toLowerCase();
    const files: Array<{ relativePath: string; size: number; modified: Date }> = [];
    let scanned = 0;
    const walk = async (directory: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scanned >= MAX_SCANNED_FILES) return;
        const path = resolve(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          scanned += 1;
          await walk(path);
        } else if (entry.isFile()) {
          scanned += 1;
          const relPath = relative(workspace, path).split(sep).join("/");
          if (suffixLower && !relPath.toLowerCase().endsWith(suffixLower)) continue;
          try {
            const info = await stat(path);
            files.push({
              relativePath: relPath,
              size: info.size,
              modified: info.mtime,
            });
          } catch {
            // 跳过不可读或已消失的临时文件
          }
        }
      }
    };
    await walk(workspace);
    return files
      .sort((a, b) => b.modified.getTime() - a.modified.getTime())
      .slice(0, MAX_LISTED_FILES);
  }

  /** 安全解析工作区内的输出路径；拒绝绝对路径、越界和符号链接 */
  async resolveWorkspaceOutputPath(userId: string, relativePath: string): Promise<{
    path: string;
    relativePath: string;
  }> {
    if (this.driver) {
      if (typeof this.driver.resolveWorkspaceOutputPath !== "function") {
        throw new Error("当前用户空间驱动不支持解析工作区输出路径。");
      }
      return this.driver.resolveWorkspaceOutputPath(userId, relativePath);
    }
    if (!relativePath || isAbsolute(relativePath)) throw new Error("输出路径必须是工作区相对路径。");
    const workspace = (await this.resolveSafeWorkspaceDir(userId, true))!;
    const requested = resolve(workspace, relativePath);
    if (requested !== workspace && !requested.startsWith(workspace + sep)) {
      throw new Error("输出路径超出工作区。");
    }

    const parentParts = relative(workspace, dirname(requested)).split(sep).filter(Boolean);
    await this.ensureSafeSubdir(workspace, parentParts);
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

  /** 安全写入工作区内的普通文件（拒绝绝对路径、越界、符号链接及超过 20 MiB 内容），原子落盘。 */
  async writeWorkspaceFile(
    userId: string,
    relativePath: string,
    data: Buffer,
  ): Promise<{ path: string; relativePath: string; size: number }> {
    if (data.length > MAX_OUTGOING_FILE_BYTES) {
      throw new Error("写入文件超过 20 MiB 限制。");
    }
    if (this.driver) {
      if (typeof this.driver.writeWorkspaceFile !== "function") {
        throw new Error("当前用户空间驱动不支持写入工作区文件。");
      }
      return this.driver.writeWorkspaceFile(userId, relativePath, data);
    }
    const target = await this.resolveWorkspaceOutputPath(userId, relativePath);
    const tmp = `${target.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, target.path);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    return {
      path: target.path,
      relativePath: target.relativePath,
      size: data.length,
    };
  }

  /** 安全读取待发送或导入的文件：必须是工作区内非符号链接普通文件，且不超过 20 MiB */
  async readWorkspaceFile(userId: string, relativePath: string): Promise<WorkspaceFileContent> {
    if (this.driver) {
      return this.driver.readWorkspaceFile(userId, relativePath);
    }
    if (!relativePath || isAbsolute(relativePath)) throw new Error("文件路径必须是工作区相对路径。");
    const workspace = await this.resolveSafeWorkspaceDir(userId, false);
    if (!workspace) {
      throw new Error(`工作区中找不到文件：${relativePath}`);
    }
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
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await open(actual, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("只能发送普通文件。");
      if (info.size > MAX_OUTGOING_FILE_BYTES) throw new Error("文件超过 20 MiB 发送限制。");
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_OUTGOING_FILE_BYTES) throw new Error("文件超过 20 MiB 发送限制。");
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      const data = Buffer.concat(chunks, total);
      return {
        path: actual,
        relativePath: relative(workspace, actual).split(sep).join("/"),
        size: data.length,
        data,
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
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
