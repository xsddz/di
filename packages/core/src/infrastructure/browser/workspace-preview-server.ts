/**
 * WorkspacePreviewServer：面向单个用户工作区的按需只读本地静态预览服务。
 *
 * 为什么不用 file://？
 * - 现代 HTML 页面（ES Module、相对路径 CSS/JS/JSON、Canvas/SVG）在 Chromium file:// 下受同源限制会大量报错；
 * - 开放任意 file:// 存在读取 /etc/passwd 或 ~/.pi/agent/auth.json 的越权风险。
 *
 * 安全不变量：
 * 1. 仅绑定 127.0.0.1 随机端口，带 32 位随机路径前缀令牌（/<token>/...）；
 * 2. 严格限制在单个用户的 workspaceDir 内，逐段 lstat + realpath 拒绝任何符号链接逃逸与父目录穿越；
 * 3. 仅允许 GET/HEAD 普通文件，单文件上限 20 MiB，随浏览器空闲自动关闭。
 */
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { AllowedPreviewPrefix } from "./network-guard.js";

const MAX_PREVIEW_FILE_BYTES = 20 * 1024 * 1024;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
};

export interface WorkspacePreviewTarget {
  url: string;
  relativePath: string;
  allowedPrefix: AllowedPreviewPrefix;
}

export class WorkspacePreviewServer {
  private server?: Server;
  private origin?: string;
  private readonly token = randomBytes(16).toString("hex");
  private workspaceReal?: string;

  constructor(private readonly workspaceDir: string) {}

  get allowedPrefix(): AllowedPreviewPrefix | undefined {
    if (!this.origin) return undefined;
    return { origin: this.origin, pathPrefix: `/${this.token}` };
  }

  /** 启动本地只读预览服务并校验目标文件确实存在于用户工作区内。 */
  async preparePreviewUrl(rawRelativePath: string): Promise<WorkspacePreviewTarget> {
    const cleanRel = rawRelativePath
      .trim()
      .replace(/^workspace:\/\//i, "")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("\0") || cleanRel.includes("\\")) {
      throw new Error(`无效的工作区文件路径：${rawRelativePath}`);
    }

    const { relativePath } = await this.resolveSafeFile(cleanRel);
    await this.ensureStarted();
    const encodedPath = relativePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return {
      url: `${this.origin!}/${this.token}/${encodedPath}`,
      relativePath,
      allowedPrefix: { origin: this.origin!, pathPrefix: `/${this.token}` },
    };
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = undefined;
    this.origin = undefined;
    if (!srv) return;
    srv.closeAllConnections?.();
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }

  private async ensureWorkspaceReal(): Promise<string> {
    if (this.workspaceReal) return this.workspaceReal;
    const target = resolve(this.workspaceDir);
    const info = await lstat(target).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("工作区目录不存在或包含符号链接，无法启动本地 HTML 预览。");
    }
    this.workspaceReal = await realpath(target);
    return this.workspaceReal;
  }

  private async resolveSafeFile(relativePath: string): Promise<{ absolutePath: string; relativePath: string }> {
    if (!relativePath || isAbsolute(relativePath)) {
      throw new Error("本地预览路径必须是工作区相对路径。");
    }
    const wsReal = await this.ensureWorkspaceReal();
    const requested = resolve(wsReal, relativePath);
    if (requested !== wsReal && !requested.startsWith(wsReal + sep)) {
      throw new Error("本地预览路径超出工作区范围。");
    }
    const parts = relative(wsReal, requested).split(sep).filter(Boolean);
    if (parts.length === 0) {
      throw new Error("请指定具体的 HTML 文件路径，例如 demo.html 或 dist/index.html。");
    }
    let cursor = wsReal;
    for (const part of parts) {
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
        throw new Error("本地预览路径包含符号链接，禁止访问。");
      }
    }
    const actual = await realpath(requested);
    if (actual !== wsReal && !actual.startsWith(wsReal + sep)) {
      throw new Error("文件指向工作区外部，禁止预览。");
    }
    const finalInfo = await lstat(actual);
    if (!finalInfo.isFile()) {
      throw new Error(`目标路径不是普通文件：${relativePath}`);
    }
    return {
      absolutePath: actual,
      relativePath: relative(wsReal, actual).split(sep).join("/"),
    };
  }

  private async ensureStarted(): Promise<void> {
    if (this.server && this.origin) return;
    await this.ensureWorkspaceReal();
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", rejectListen);
        resolveListen();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("无法获取工作区预览服务监听端口。");
    }
    this.server = server;
    this.origin = `http://127.0.0.1:${addr.port}`;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const prefix = `/${this.token}/`;
    let pathname: string;
    try {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      pathname = parsed.pathname;
    } catch {
      res.writeHead(400).end("Bad Request");
      return;
    }

    if (!pathname.startsWith(prefix)) {
      res.writeHead(404).end("Not Found");
      return;
    }

    const encodedRel = pathname.slice(prefix.length);
    let relPath: string;
    try {
      relPath = encodedRel
        .split("/")
        .map((segment) => decodeURIComponent(segment))
        .join("/");
    } catch {
      res.writeHead(400).end("Invalid Path");
      return;
    }

    if (!relPath || relPath.endsWith("/")) {
      relPath = `${relPath}index.html`;
    }
    if (relPath.includes("\0") || relPath.includes("\\")) {
      res.writeHead(403).end("Forbidden");
      return;
    }

    try {
      const { absolutePath } = await this.resolveSafeFile(relPath);
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const handle = await open(absolutePath, flags);
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          res.writeHead(403).end("Forbidden");
          return;
        }
        if (info.size > MAX_PREVIEW_FILE_BYTES) {
          res.writeHead(413).end("File Too Large");
          return;
        }
        const mime = MIME_TYPES[extname(absolutePath).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": String(info.size),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(64 * 1024);
        while (true) {
          const { bytesRead } = await handle.read(buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > MAX_PREVIEW_FILE_BYTES) {
            res.destroy();
            return;
          }
          chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
        }
        res.end(Buffer.concat(chunks, total));
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
      }
    }
  }
}
