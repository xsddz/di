/**
 * UserSpace：用户家目录生命周期管理。
 *
 * 家目录即用户的世界范围（docs/overview.md §3.2）：
 * - /{dataDir}/homes/{userId}/.pi/agent/   pi 配置、会话、认证
 * - /{dataDir}/homes/{userId}/workspace/   对话中文件操作的默认 cwd
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import type { ConversationScope } from "../../ports/platform/types.js";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const AGENT_SUBDIRS = ["sessions", "skills", "extensions", "prompts", "themes"];
const MAX_OUTGOING_FILE_BYTES = 20 * 1024 * 1024;
const MAX_LISTED_FILES = 100;

export class UserSpace {
  constructor(private readonly dataDir: string) {}

  home(userId: string): string {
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
    const agentDir = this.agentDir(userId);
    await mkdir(agentDir, { recursive: true });
    await Promise.all(AGENT_SUBDIRS.map((d) => mkdir(resolve(agentDir, d), { recursive: true })));
    await mkdir(this.workspace(userId), { recursive: true });
    await mkdir(this.inbox(userId), { recursive: true });
  }

  /** 列出工作区普通文件，不跟随符号链接，最近修改优先 */
  async listWorkspaceFiles(userId: string): Promise<Array<{
    relativePath: string;
    size: number;
    modified: Date;
  }>> {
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
  async readWorkspaceFile(userId: string, relativePath: string): Promise<{
    path: string;
    relativePath: string;
    size: number;
    data: Buffer;
  }> {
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
      if ((await lstat(cursor)).isSymbolicLink()) {
        throw new Error("文件路径包含符号链接，禁止发送。");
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
    return abs === home || abs.startsWith(home + "/");
  }
}
