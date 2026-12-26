import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type EditOperations,
  type ReadOperations,
  type ToolDefinition,
  type WriteOperations,
} from "../sdk/pi-sdk.js";

function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

/**
 * Agent 文件工具边界。相对路径从 workspace 解析，但可访问当前用户完整 Home。
 * 对已有目标使用 realpath，对新目标检查最近的现有祖先，阻止符号链接逃出 Home。
 */
export class UserHomeFileBoundary {
  private rootRealPath?: string;

  constructor(
    readonly homeDir: string,
    readonly workspaceDir: string,
  ) {}

  private async root(): Promise<string> {
    if (!this.rootRealPath) {
      await mkdir(this.homeDir, { recursive: true });
      this.rootRealPath = await realpath(this.homeDir);
    }
    return this.rootRealPath;
  }

  private lexical(path: string, rootRealPath?: string): string {
    const target = isAbsolute(path) ? resolve(path) : resolve(this.workspaceDir, path);
    const home = resolve(this.homeDir);
    const insideHome = isInside(home, target) || (rootRealPath ? isInside(rootRealPath, target) : false);
    if (!insideHome) throw new Error("工具路径超出当前用户家目录。");
    return target;
  }

  private async nearestExisting(path: string): Promise<string> {
    let current = path;
    for (;;) {
      try {
        await lstat(current);
        return current;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const parent = dirname(current);
        if (parent === current) throw new Error("无法验证工具路径边界。");
        current = parent;
      }
    }
  }

  async existing(path: string): Promise<string> {
    const root = await this.root();
    const target = this.lexical(path, root);
    let resolved: string;
    try {
      resolved = await realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("目标文件不存在。");
      throw error;
    }
    if (!isInside(root, resolved)) throw new Error("工具路径通过符号链接超出当前用户家目录。");
    return target;
  }

  async writable(path: string): Promise<string> {
    const root = await this.root();
    const target = this.lexical(path, root);
    const existing = await this.nearestExisting(target);
    let resolved: string;
    try {
      resolved = await realpath(existing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("工具路径包含无效或悬空符号链接。");
      }
      throw error;
    }
    if (!isInside(root, resolved)) throw new Error("工具路径通过符号链接超出当前用户家目录。");
    return target;
  }
}

const VALID_BMP_DIB_SIZES = new Set([12, 40, 52, 56, 108, 124]);

function detectImageMime(data: Buffer, length = data.length): string | undefined {
  if (length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (length >= 6) {
    const gif = data.subarray(0, 6).toString("ascii");
    if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  }
  if (length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (length >= 26 && data[0] === 0x42 && data[1] === 0x4d) {
    const dibSize = data.readUInt32LE(14);
    const width = dibSize === 12 ? data.readUInt16LE(18) : data.readInt32LE(18);
    const height = dibSize === 12 ? data.readUInt16LE(20) : data.readInt32LE(22);
    if (VALID_BMP_DIB_SIZES.has(dibSize) && width > 0 && height !== 0) {
      return "image/bmp";
    }
  }
  return undefined;
}

async function detectImageMimeFromFile(path: string): Promise<string | undefined> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(64);
    const { bytesRead } = await fh.read(buf, 0, 64, 0);
    return detectImageMime(buf, bytesRead);
  } finally {
    await fh.close();
  }
}

function rewriteUserHomePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  if (trimmed === "~") return resolve(homeDir);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homeDir, trimmed.slice(2));
  }
  return rawPath;
}

function wrapToolWithUserHomeExpansion<T extends ToolDefinition<any, any, any>>(tool: T, homeDir: string): T {
  return {
    ...tool,
    execute(toolCallId, params, signal, onUpdate, ctx) {
      if (params && typeof params === "object" && typeof (params as { path?: unknown }).path === "string") {
        const nextPath = rewriteUserHomePath((params as { path: string }).path, homeDir);
        if (nextPath !== (params as { path: string }).path) {
          return tool.execute(toolCallId, { ...params, path: nextPath }, signal, onUpdate, ctx);
        }
      }
      return tool.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

export function createUserHomeFileTools(homeDir: string, workspaceDir: string): Array<ToolDefinition<any, any, any>> {
  const boundary = new UserHomeFileBoundary(homeDir, workspaceDir);
  const readOperations: ReadOperations = {
    async access(path) { await access(await boundary.existing(path), constants.R_OK); },
    async readFile(path) { return readFile(await boundary.existing(path)); },
    async detectImageMimeType(path) { return detectImageMimeFromFile(await boundary.existing(path)); },
  };
  const editOperations: EditOperations = {
    async access(path) { await access(await boundary.existing(path), constants.R_OK | constants.W_OK); },
    async readFile(path) { return readFile(await boundary.existing(path)); },
    async writeFile(path, content) { await writeFile(await boundary.existing(path), content, "utf8"); },
  };
  const writeOperations: WriteOperations = {
    async mkdir(path) { await mkdir(await boundary.writable(path), { recursive: true }); },
    async writeFile(path, content) { await writeFile(await boundary.writable(path), content, "utf8"); },
  };
  return [
    wrapToolWithUserHomeExpansion(createReadToolDefinition(workspaceDir, { operations: readOperations }), homeDir),
    wrapToolWithUserHomeExpansion(createEditToolDefinition(workspaceDir, { operations: editOperations }), homeDir),
    wrapToolWithUserHomeExpansion(createWriteToolDefinition(workspaceDir, { operations: writeOperations }), homeDir),
  ];
}
