import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  EditOperations,
  ReadOperations,
  ToolDefinition,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";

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
    await mkdir(this.homeDir, { recursive: true });
    return this.rootRealPath ??= await realpath(this.homeDir);
  }

  private lexical(path: string): string {
    const target = isAbsolute(path) ? resolve(path) : resolve(this.workspaceDir, path);
    const home = resolve(this.homeDir);
    if (!isInside(home, target)) throw new Error("工具路径超出当前用户家目录。");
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
    const target = this.lexical(path);
    const root = await this.root();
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
    const target = this.lexical(path);
    const root = await this.root();
    const existing = await this.nearestExisting(target);
    const resolved = await realpath(existing);
    if (!isInside(root, resolved)) throw new Error("工具路径通过符号链接超出当前用户家目录。");
    return target;
  }
}

function detectImageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 6).toString("ascii") === "GIF87a" || data.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (data.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  return undefined;
}

export function createUserHomeFileTools(homeDir: string, workspaceDir: string): Array<ToolDefinition<any, any, any>> {
  const boundary = new UserHomeFileBoundary(homeDir, workspaceDir);
  const readOperations: ReadOperations = {
    async access(path) { await access(await boundary.existing(path), constants.R_OK); },
    async readFile(path) { return readFile(await boundary.existing(path)); },
    async detectImageMimeType(path) { return detectImageMime(await readFile(await boundary.existing(path))); },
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
    createReadToolDefinition(workspaceDir, { operations: readOperations }),
    createEditToolDefinition(workspaceDir, { operations: editOperations }),
    createWriteToolDefinition(workspaceDir, { operations: writeOperations }),
  ];
}
