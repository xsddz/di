/**
 * CdpBrowserManager：实现 BrowserPort 的纯 TypeScript 轻量 CDP 浏览器管理器。
 *
 * 核心特性：
 * - local 模式：每用户按需拉起独立无头 Chromium（在 os-user 模式下直接运行于降权 Worker 的真实 UID/GID）；
 * - remote 模式：通过 CDP 连接远端浏览器并为每用户创建独立 Target.createBrowserContext 隔离 Cookie/Storage；
 * - 本地 HTML 预览：通过 WorkspacePreviewServer 在 127.0.0.1 随机端口 + 随机前缀令牌安全预览用户 ~/workspace/ HTML；
 * - 低内存保护：独立短空闲回收（默认 3 分钟关闭 Chromium 保留磁盘 Profile）、单用户最多 3 标签页与进程组清理。
 */
import { extname } from "node:path";
import type { UserSpace } from "../../domain/userspace/user-space.js";
import {
  DEFAULT_BROWSER_CONFIG,
  type BrowserActInput,
  type BrowserActionResult,
  type BrowserConfig,
  type BrowserEvalOptions,
  type BrowserEvalResult,
  type BrowserOpenOptions,
  type BrowserOpenResult,
  type BrowserPort,
  type BrowserScreenshotOptions,
  type BrowserScreenshotResult,
  type BrowserSnapshotOptions,
  type BrowserSnapshotResult,
} from "../../ports/browser/browser.js";
import { CdpClient, resolveCdpWebSocketUrl } from "./cdp-client.js";
import { launchHeadlessChromium, type LaunchedChromium } from "./chromium-launcher.js";
import { assertBrowserUrlAllowed } from "./network-guard.js";
import {
  buildSnapshotScript,
  formatBrowserSnapshot,
  type RawPageSnapshotPayload,
} from "./snapshot-extractor.js";
import { WorkspacePreviewServer } from "./workspace-preview-server.js";

const SWEEP_INTERVAL_MS = 30_000;
const MAX_FULLPAGE_HEIGHT = 12_000;
const MAX_FULLPAGE_WIDTH = 4_000;
const MAX_PREVIEW_IMAGE_BYTES = 1_500_000;
const MAX_EVAL_RESULT_CHARS = 12_000;
const DEFAULT_MAX_PAGES_PER_USER = 3;

interface PageHandle {
  scopeKey: string;
  targetId: string;
  sessionId: string;
  lastAccess: number;
  lastBlockedReason?: string;
  unsubscribeFetch?: () => void;
}

interface UserBrowserState {
  userId: string;
  cdp: CdpClient;
  launched?: LaunchedChromium;
  browserContextId?: string;
  previewServer?: WorkspacePreviewServer;
  pages: Map<string, PageHandle>;
  lastAccess: number;
  activeOps: number;
}

const SPECIAL_KEY_MAP: Readonly<Record<string, { key: string; code: string; keyCode: number; text?: string }>> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function sanitizeSlug(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || "page";
}

function formatScreenshotTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function normalizeScreenshotPath(filename: string | undefined, titleOrUrl: string): string {
  if (!filename?.trim()) {
    return `screenshots/${formatScreenshotTimestamp()}-${sanitizeSlug(titleOrUrl)}.png`;
  }
  const trimmed = filename.trim().replace(/^\.\//, "");
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0") || trimmed.split("/").includes("..")) {
    throw new Error(`无效的截图文件名：${filename}（须为工作区相对路径且不能包含 ..）`);
  }
  const withDir = trimmed.includes("/") ? trimmed : `screenshots/${trimmed}`;
  const ext = extname(withDir).toLowerCase();
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
    return withDir;
  }
  return `${withDir}.png`;
}

function classifyOpenTarget(rawTarget: string): { kind: "url"; url: string } | { kind: "workspace"; relativePath: string } {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    throw new Error("请提供要打开的网页 URL 或工作区本地 HTML 文件路径。");
  }
  if (/^workspace:\/\//i.test(trimmed)) {
    return { kind: "workspace", relativePath: trimmed };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: "url", url: trimmed };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    // 交给 assertBrowserUrlAllowed 抛出统一安全错误（拒绝 file://、javascript: 等）
    return { kind: "url", url: trimmed };
  }
  if (trimmed.startsWith("./") || /\.(?:html?|xhtml|svg)$/i.test(trimmed)) {
    return { kind: "workspace", relativePath: trimmed };
  }
  throw new Error(
    `无法识别目标地址：${trimmed}。请输入完整的 http(s):// 网址，或工作区本地 HTML 文件相对路径（例如 demo.html、dist/index.html 或 workspace://dist/index.html）。`,
  );
}

function maskPreviewUrl(rawUrl: string, state: UserBrowserState): string {
  const allowed = state.previewServer?.allowedPrefix;
  if (!allowed) return rawUrl;
  const fullPrefix = `${allowed.origin}${allowed.pathPrefix}/`;
  if (!rawUrl.startsWith(fullPrefix)) return rawUrl;
  const tail = rawUrl.slice(fullPrefix.length);
  const queryIdx = tail.search(/[?#]/);
  const pathPart = queryIdx === -1 ? tail : tail.slice(0, queryIdx);
  const suffix = queryIdx === -1 ? "" : tail.slice(queryIdx);
  const decoded = pathPart
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
  return `workspace://${decoded}${suffix}`;
}

export interface CdpBrowserManagerOptions {
  userSpace: UserSpace;
  config?: Partial<BrowserConfig>;
  /** 仅测试注入用：自定义本地浏览器启动函数。 */
  launchChromium?: typeof launchHeadlessChromium;
}

export class CdpBrowserManager implements BrowserPort {
  private readonly config: BrowserConfig;
  private readonly launchFn: typeof launchHeadlessChromium;
  private readonly states = new Map<string, UserBrowserState>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private sweeper?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly options: CdpBrowserManagerOptions) {
    this.config = {
      ...DEFAULT_BROWSER_CONFIG,
      ...(options.config ?? {}),
      viewport: {
        ...DEFAULT_BROWSER_CONFIG.viewport,
        ...(options.config?.viewport ?? {}),
      },
    };
    this.launchFn = options.launchChromium ?? launchHeadlessChromium;
  }

  get browserConfig(): BrowserConfig {
    return this.config;
  }

  async open(
    userId: string,
    scopeKey: string,
    target: string,
    options: BrowserOpenOptions = {},
  ): Promise<BrowserOpenResult> {
    return this.runForUser(userId, async (state) => {
      const classified = classifyOpenTarget(target);
      let navigateUrl: string;
      let workspaceFile: string | undefined;

      if (classified.kind === "workspace") {
        if (this.config.mode === "remote") {
          throw new Error(
            "远程 CDP 浏览器模式（browser.mode = \"remote\"）不支持直接预览本机工作区 HTML 文件；请改用 local 模式或通过可访问的 HTTP(S) 网址打开。",
          );
        }
        await this.options.userSpace.ensureHome(userId);
        if (!state.previewServer) {
          state.previewServer = new WorkspacePreviewServer(this.options.userSpace.workspace(userId));
        }
        const prepared = await state.previewServer.preparePreviewUrl(classified.relativePath);
        navigateUrl = prepared.url;
        workspaceFile = prepared.relativePath;
      } else {
        const validated = await assertBrowserUrlAllowed(classified.url, {
          allowPrivateNetwork: this.config.allowPrivateNetwork,
          allowedPreview: state.previewServer?.allowedPrefix,
          isDocumentNavigation: true,
        });
        navigateUrl = validated.toString();
      }

      const page = await this.ensurePage(state, scopeKey);
      page.lastBlockedReason = undefined;
      const timeoutMs = options.timeoutMs ?? this.config.navigationTimeoutMs;
      const waitEvent = options.waitUntil === "domcontentloaded"
        ? "Page.domContentEventFired"
        : "Page.loadEventFired";

      const loadWaiter = state.cdp
        .waitForEvent(waitEvent, (_params, sid) => sid === page.sessionId, timeoutMs)
        .catch(() => undefined);

      const navRes = await state.cdp.send<{ errorText?: string }>(
        "Page.navigate",
        { url: navigateUrl },
        page.sessionId,
        timeoutMs,
      );
      if (navRes.errorText) {
        if (page.lastBlockedReason) {
          throw new Error(page.lastBlockedReason);
        }
        throw new Error(`页面导航失败（${navRes.errorText}）：${workspaceFile ? `workspace://${workspaceFile}` : target}`);
      }

      await loadWaiter;
      // 留短窗口等待 SPA 初始渲染稳定
      await sleep(200);

      const snapshot = await this.extractSnapshot(state, page, { mode: "interactive" });
      return {
        url: snapshot.url,
        title: snapshot.title,
        ...(workspaceFile ? { workspaceFile } : {}),
        snapshot,
      };
    });
  }

  async snapshot(
    userId: string,
    scopeKey: string,
    options: BrowserSnapshotOptions = {},
  ): Promise<BrowserSnapshotResult> {
    return this.runForUser(userId, async (state) => {
      const page = this.requireExistingPage(state, scopeKey);
      return this.extractSnapshot(state, page, options);
    });
  }

  async act(
    userId: string,
    scopeKey: string,
    input: BrowserActInput,
  ): Promise<BrowserActionResult> {
    return this.runForUser(userId, async (state) => {
      const page = this.requireExistingPage(state, scopeKey);
      const timeoutMs = input.timeoutMs ?? this.config.navigationTimeoutMs;
      let summary = "";

      switch (input.action) {
        case "wait": {
          const ms = Math.max(50, Math.min(10_000, Math.round(input.amount ?? 1_000)));
          await sleep(ms);
          summary = `已等待 ${ms}ms`;
          break;
        }
        case "back":
        case "forward": {
          const hist = await state.cdp.send<{
            currentIndex?: number;
            entries?: Array<{ id: number; url: string }>;
          }>("Page.getNavigationHistory", {}, page.sessionId, timeoutMs);
          const entries = hist.entries ?? [];
          const idx = hist.currentIndex ?? 0;
          const targetIdx = input.action === "back" ? idx - 1 : idx + 1;
          const targetEntry = entries[targetIdx];
          if (!targetEntry) {
            throw new Error(input.action === "back" ? "当前页面没有可后退的历史记录。" : "当前页面没有可前进的历史记录。");
          }
          const waiter = state.cdp
            .waitForEvent("Page.loadEventFired", (_p, sid) => sid === page.sessionId, timeoutMs)
            .catch(() => undefined);
          await state.cdp.send("Page.navigateToHistoryEntry", { entryId: targetEntry.id }, page.sessionId, timeoutMs);
          await waiter;
          await sleep(150);
          summary = input.action === "back" ? "已返回上一页" : "已前进到下一页";
          break;
        }
        case "scroll": {
          const direction = input.direction ?? "down";
          const amount = Math.max(50, Math.min(5_000, Math.round(input.amount ?? Math.round(this.config.viewport.height * 0.8))));
          await this.evalOnPage(
            state,
            page,
            `(() => {
              const dir = ${JSON.stringify(direction)};
              const delta = ${amount};
              if (dir === "top") window.scrollTo(0, 0);
              else if (dir === "bottom") window.scrollTo(0, document.documentElement.scrollHeight || document.body?.scrollHeight || 0);
              else if (dir === "up") window.scrollBy(0, -delta);
              else window.scrollBy(0, delta);
              return true;
            })()`,
            timeoutMs,
          );
          await sleep(150);
          summary = `已向 ${direction} 滚动页面`;
          break;
        }
        case "press": {
          const keyName = input.value?.trim();
          if (!keyName) throw new Error("press 操作必须提供 value（按键名，例如 Enter、Escape、Tab）。");
          const spec = SPECIAL_KEY_MAP[keyName] ?? {
            key: keyName,
            code: keyName.length === 1 ? `Key${keyName.toUpperCase()}` : keyName,
            keyCode: keyName.length === 1 ? keyName.charCodeAt(0) : 0,
            text: keyName.length === 1 ? keyName : undefined,
          };
          await state.cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: spec.text ? "keyDown" : "rawKeyDown",
              key: spec.key,
              code: spec.code,
              windowsVirtualKeyCode: spec.keyCode,
              nativeVirtualKeyCode: spec.keyCode,
              ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
            },
            page.sessionId,
            timeoutMs,
          );
          await state.cdp.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key: spec.key,
              code: spec.code,
              windowsVirtualKeyCode: spec.keyCode,
              nativeVirtualKeyCode: spec.keyCode,
            },
            page.sessionId,
            timeoutMs,
          );
          await sleep(250);
          summary = `已按下按键 ${keyName}`;
          break;
        }
        case "click": {
          const ref = normalizeRef(input.ref);
          const located = await this.evalOnPage<{ ok: boolean; x?: number; y?: number; error?: string }>(
            state,
            page,
            buildLocateRefScript(ref),
            timeoutMs,
          );
          if (!located?.ok || typeof located.x !== "number" || typeof located.y !== "number") {
            throw new Error(located?.error ?? `页面中找不到引用 @${ref}，请先调用 browser_snapshot 刷新元素列表。`);
          }
          await state.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: located.x, y: located.y }, page.sessionId, timeoutMs);
          await state.cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x: located.x, y: located.y, button: "left", clickCount: 1 },
            page.sessionId,
            timeoutMs,
          );
          await state.cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x: located.x, y: located.y, button: "left", clickCount: 1 },
            page.sessionId,
            timeoutMs,
          );
          await sleep(300);
          summary = `已点击元素 @${ref}`;
          break;
        }
        case "fill": {
          const ref = normalizeRef(input.ref);
          const value = input.value ?? "";
          const filled = await this.evalOnPage<{ ok: boolean; error?: string }>(
            state,
            page,
            buildFillRefScript(ref, value),
            timeoutMs,
          );
          if (!filled?.ok) {
            throw new Error(filled?.error ?? `无法向 @${ref} 填写内容。`);
          }
          await sleep(150);
          summary = `已向 @${ref} 填写文本`;
          break;
        }
        case "select": {
          const ref = normalizeRef(input.ref);
          const value = input.value ?? "";
          const selected = await this.evalOnPage<{ ok: boolean; chosen?: string; error?: string }>(
            state,
            page,
            buildSelectRefScript(ref, value),
            timeoutMs,
          );
          if (!selected?.ok) {
            throw new Error(selected?.error ?? `无法在 @${ref} 中选择选项 ${value}。`);
          }
          await sleep(150);
          summary = `已在 @${ref} 选择「${selected.chosen ?? value}」`;
          break;
        }
        default:
          throw new Error(`不支持的浏览器操作：${String(input.action)}`);
      }

      const snapshot = await this.extractSnapshot(state, page, { mode: "interactive" });
      return {
        url: snapshot.url,
        title: snapshot.title,
        summary,
        snapshot,
      };
    });
  }

  async screenshot(
    userId: string,
    scopeKey: string,
    options: BrowserScreenshotOptions = {},
  ): Promise<BrowserScreenshotResult> {
    return this.runForUser(userId, async (state) => {
      const page = this.requireExistingPage(state, scopeKey);
      const fullPage = Boolean(options.fullPage);
      const timeoutMs = this.config.navigationTimeoutMs;

      const meta = await this.evalOnPage<{ url: string; title: string }>(
        state,
        page,
        `({ url: String(location.href || ""), title: String(document.title || "") })`,
        timeoutMs,
      );
      const shownUrl = maskPreviewUrl(meta?.url ?? "", state);
      const title = meta?.title ?? "";

      let width = this.config.viewport.width;
      let height = this.config.viewport.height;
      const captureParams: Record<string, unknown> = {
        format: "png",
        fromSurface: true,
      };

      if (fullPage) {
        const metrics = await state.cdp.send<{
          cssContentSize?: { width?: number; height?: number };
          contentSize?: { width?: number; height?: number };
        }>("Page.getLayoutMetrics", {}, page.sessionId, timeoutMs);
        const size = metrics.cssContentSize ?? metrics.contentSize;
        width = Math.min(MAX_FULLPAGE_WIDTH, Math.max(this.config.viewport.width, Math.ceil(size?.width ?? width)));
        height = Math.min(MAX_FULLPAGE_HEIGHT, Math.max(this.config.viewport.height, Math.ceil(size?.height ?? height)));
        captureParams.captureBeyondViewport = true;
        captureParams.clip = { x: 0, y: 0, width, height, scale: 1 };
      }

      const shot = await state.cdp.send<{ data?: string }>(
        "Page.captureScreenshot",
        captureParams,
        page.sessionId,
        timeoutMs,
      );
      if (typeof shot.data !== "string" || shot.data.length === 0) {
        throw new Error("浏览器未返回有效截图数据。");
      }

      const pngBuffer = Buffer.from(shot.data, "base64");
      const targetRelPath = normalizeScreenshotPath(options.filename, title || shownUrl);
      const saved = await this.options.userSpace.writeWorkspaceFile(userId, targetRelPath, pngBuffer);

      let previewImage: BrowserScreenshotResult["previewImage"];
      if (options.format === "jpeg") {
        const jpegShot = await state.cdp.send<{ data?: string }>(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 78, fromSurface: true },
          page.sessionId,
          timeoutMs,
        ).catch(() => undefined);
        if (jpegShot?.data && Buffer.byteLength(jpegShot.data, "base64") <= MAX_PREVIEW_IMAGE_BYTES) {
          previewImage = { data: jpegShot.data, mimeType: "image/jpeg" };
        }
      } else if (pngBuffer.length <= MAX_PREVIEW_IMAGE_BYTES) {
        previewImage = { data: shot.data, mimeType: "image/png" };
      } else {
        const jpegShot = await state.cdp.send<{ data?: string }>(
          "Page.captureScreenshot",
          { format: "jpeg", quality: 75, fromSurface: true },
          page.sessionId,
          timeoutMs,
        ).catch(() => undefined);
        if (jpegShot?.data && Buffer.byteLength(jpegShot.data, "base64") <= MAX_PREVIEW_IMAGE_BYTES) {
          previewImage = { data: jpegShot.data, mimeType: "image/jpeg" };
        }
      }

      return {
        url: shownUrl,
        title,
        relativePath: saved.relativePath,
        bytes: saved.size,
        width,
        height,
        fullPage,
        ...(previewImage ? { previewImage } : {}),
      };
    });
  }

  async evaluate(
    userId: string,
    scopeKey: string,
    script: string,
    options: BrowserEvalOptions = {},
  ): Promise<BrowserEvalResult> {
    return this.runForUser(userId, async (state) => {
      const page = this.requireExistingPage(state, scopeKey);
      const trimmed = script.trim();
      if (!trimmed) throw new Error("browser_eval 需要提供非空 JavaScript 表达式或函数体。");
      const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 10_000));
      const maxChars = Math.max(500, Math.min(24_000, options.maxChars ?? MAX_EVAL_RESULT_CHARS));

      const wrapped = `(async () => {
        const __value = await (async () => { return (${trimmed}); })();
        if (__value === undefined) return "undefined";
        if (typeof __value === "string") return __value;
        try { return JSON.stringify(__value, null, 2); } catch { return String(__value); }
      })()`;

      let rawResult: string;
      try {
        const evaluated = await this.evalOnPage<string>(state, page, wrapped, timeoutMs);
        rawResult = typeof evaluated === "string" ? evaluated : JSON.stringify(evaluated);
      } catch {
        // 如果不是单个表达式而是多语句块，允许按语句体执行
        const statementWrapped = `(async () => {
          const __value = await (async () => {\n${trimmed}\n})();
          if (__value === undefined) return "undefined";
          if (typeof __value === "string") return __value;
          try { return JSON.stringify(__value, null, 2); } catch { return String(__value); }
        })()`;
        const evaluated = await this.evalOnPage<string>(state, page, statementWrapped, timeoutMs);
        rawResult = typeof evaluated === "string" ? evaluated : JSON.stringify(evaluated);
      }

      const meta = await this.evalOnPage<{ url: string; title: string }>(
        state,
        page,
        `({ url: String(location.href || ""), title: String(document.title || "") })`,
        5_000,
      ).catch(() => ({ url: "", title: "" }));

      let truncated = false;
      let resultText = rawResult;
      if (resultText.length > maxChars) {
        resultText = `${resultText.slice(0, maxChars)}\n\n[...结果已按 ${maxChars} 字符截断]`;
        truncated = true;
      }

      return {
        url: maskPreviewUrl(meta.url, state),
        title: meta.title,
        resultText,
        truncated,
      };
    });
  }

  async closeUser(userId: string): Promise<void> {
    const state = this.states.get(userId);
    if (!state) return;
    this.states.delete(userId);
    await this.disposeState(state);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
    const entries = [...this.states.values()];
    this.states.clear();
    await Promise.all(entries.map((state) => this.disposeState(state)));
  }

  private startSweeper(): void {
    if (this.sweeper || this.closed) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [userId, state] of [...this.states]) {
        if (state.activeOps > 0) continue;
        if (now - state.lastAccess > this.config.idleTimeoutMs) {
          void this.closeUser(userId).catch(() => undefined);
        }
      }
    }, SWEEP_INTERVAL_MS);
    this.sweeper.unref?.();
  }

  private runForUser<T>(userId: string, fn: (state: UserBrowserState) => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("浏览器服务已关闭。"));
    }
    const prev = this.queues.get(userId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const state = await this.ensureUserState(userId);
      state.activeOps += 1;
      state.lastAccess = Date.now();
      try {
        return await fn(state);
      } finally {
        state.activeOps = Math.max(0, state.activeOps - 1);
        state.lastAccess = Date.now();
      }
    });
    const tracked = next.catch(() => undefined).finally(() => {
      if (this.queues.get(userId) === tracked) {
        this.queues.delete(userId);
      }
    });
    this.queues.set(userId, tracked);
    return next;
  }

  private async ensureUserState(userId: string): Promise<UserBrowserState> {
    this.startSweeper();
    const existing = this.states.get(userId);
    if (existing && !existing.cdp.isClosed) {
      existing.lastAccess = Date.now();
      return existing;
    }
    if (existing) {
      this.states.delete(userId);
      await this.disposeState(existing);
    }

    let cdp: CdpClient;
    let launched: LaunchedChromium | undefined;
    let browserContextId: string | undefined;

    if (this.config.mode === "remote") {
      if (!this.config.cdpUrl?.trim()) {
        throw new Error("browser.mode = \"remote\" 但未配置 browser.cdpUrl。");
      }
      const resolved = await resolveCdpWebSocketUrl(this.config.cdpUrl, {
        authToken: this.config.cdpAuthToken,
        timeoutMs: 10_000,
      });
      cdp = await CdpClient.connect(resolved.wsUrl, {
        authToken: this.config.cdpAuthToken,
        timeoutMs: 10_000,
      });
      try {
        const ctx = await cdp.send<{ browserContextId?: string }>(
          "Target.createBrowserContext",
          { disposeOnDetach: true },
          undefined,
          10_000,
        );
        browserContextId = ctx.browserContextId;
      } catch (error) {
        cdp.close();
        throw error;
      }
    } else {
      await this.options.userSpace.ensureHome(userId);
      launched = await this.launchFn({
        executablePath: this.config.executablePath,
        userHomeDir: this.options.userSpace.home(userId),
        persistProfile: this.config.persistProfile,
        viewport: this.config.viewport,
      });
      try {
        cdp = await CdpClient.connect(launched.wsUrl, { timeoutMs: 10_000 });
      } catch (error) {
        await launched.close().catch(() => undefined);
        throw error;
      }
    }

    const state: UserBrowserState = {
      userId,
      cdp,
      launched,
      browserContextId,
      pages: new Map(),
      lastAccess: Date.now(),
      activeOps: 0,
    };

    cdp.onClose(() => {
      if (this.states.get(userId) === state) {
        this.states.delete(userId);
        void this.disposeState(state).catch(() => undefined);
      }
    });

    this.states.set(userId, state);
    return state;
  }

  private requireExistingPage(state: UserBrowserState, scopeKey: string): PageHandle {
    const page = state.pages.get(scopeKey);
    if (!page) {
      throw new Error("当前会话尚未打开网页，请先调用 browser_open 打开网址或工作区 HTML 文件。");
    }
    page.lastAccess = Date.now();
    return page;
  }

  private async ensurePage(state: UserBrowserState, scopeKey: string): Promise<PageHandle> {
    const existing = state.pages.get(scopeKey);
    if (existing) {
      existing.lastAccess = Date.now();
      return existing;
    }

    const maxPages = Math.max(1, this.config.maxPagesPerUser ?? DEFAULT_MAX_PAGES_PER_USER);
    while (state.pages.size >= maxPages) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [k, handle] of state.pages) {
        if (handle.lastAccess < oldestTime) {
          oldestTime = handle.lastAccess;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const evicted = state.pages.get(oldestKey);
      state.pages.delete(oldestKey);
      if (evicted) {
        evicted.unsubscribeFetch?.();
        await state.cdp.send("Target.closeTarget", { targetId: evicted.targetId }, undefined, 5_000).catch(() => undefined);
      }
    }

    const created = await state.cdp.send<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
        ...(state.browserContextId ? { browserContextId: state.browserContextId } : {}),
      },
      undefined,
      10_000,
    );
    const attached = await state.cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId: created.targetId, flatten: true },
      undefined,
      10_000,
    );

    const sessionId = attached.sessionId;
    await state.cdp.send("Page.enable", {}, sessionId, 10_000);
    await state.cdp.send("Runtime.enable", {}, sessionId, 10_000);
    await state.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: this.config.viewport.width,
        height: this.config.viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      },
      sessionId,
      10_000,
    );

    const page: PageHandle = {
      scopeKey,
      targetId: created.targetId,
      sessionId,
      lastAccess: Date.now(),
    };

    // 启用 CDP Fetch 请求拦截：始终拦截 file:// / chrome://，并在 allowPrivateNetwork=false 时拦截重定向或页面内私网 SSRF
    await state.cdp.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
      sessionId,
      10_000,
    );
    page.unsubscribeFetch = state.cdp.on("Fetch.requestPaused", (params, eventSessionId) => {
      if (eventSessionId !== sessionId) return;
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      const req = params.request as { url?: unknown } | undefined;
      const reqUrl = typeof req?.url === "string" ? req.url : "";
      const resourceType = typeof params.resourceType === "string" ? params.resourceType : "";
      if (!requestId) return;

      void (async () => {
        try {
          await assertBrowserUrlAllowed(reqUrl, {
            allowPrivateNetwork: this.config.allowPrivateNetwork,
            allowedPreview: state.previewServer?.allowedPrefix,
            isDocumentNavigation: resourceType === "Document",
          });
          await state.cdp.send("Fetch.continueRequest", { requestId }, sessionId, 5_000).catch(() => undefined);
        } catch (error) {
          if (resourceType === "Document") {
            page.lastBlockedReason = error instanceof Error ? error.message : String(error);
          }
          await state.cdp.send(
            "Fetch.failRequest",
            { requestId, errorReason: "AccessDenied" },
            sessionId,
            5_000,
          ).catch(() => undefined);
        }
      })();
    });

    state.pages.set(scopeKey, page);
    return page;
  }

  private async extractSnapshot(
    state: UserBrowserState,
    page: PageHandle,
    options: BrowserSnapshotOptions,
  ): Promise<BrowserSnapshotResult> {
    const script = buildSnapshotScript({
      mode: options.mode,
      maxTextChars: options.maxChars,
    });
    const raw = await this.evalOnPage<RawPageSnapshotPayload>(state, page, script, 10_000);
    const displayUrl = maskPreviewUrl(raw?.url ?? "", state);
    return formatBrowserSnapshot(
      raw ?? {
        url: "",
        title: "",
        scroll: { y: 0, viewportHeight: this.config.viewport.height, documentHeight: 0 },
        elements: [],
        textExcerpt: "",
      },
      {
        mode: options.mode,
        maxChars: options.maxChars,
        displayUrl,
      },
    );
  }

  private async evalOnPage<T>(
    state: UserBrowserState,
    page: PageHandle,
    expression: string,
    timeoutMs: number,
  ): Promise<T> {
    const res = await state.cdp.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        timeout: timeoutMs,
      },
      page.sessionId,
      timeoutMs + 2_000,
    );
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "脚本执行异常";
      throw new Error(`页面脚本执行失败：${detail.slice(0, 500)}`);
    }
    return res.result?.value as T;
  }

  private async disposeState(state: UserBrowserState): Promise<void> {
    for (const page of state.pages.values()) {
      page.unsubscribeFetch?.();
    }
    if (!state.cdp.isClosed) {
      for (const page of state.pages.values()) {
        await state.cdp.send("Target.closeTarget", { targetId: page.targetId }, undefined, 2_000).catch(() => undefined);
      }
      if (state.browserContextId) {
        await state.cdp.send(
          "Target.disposeBrowserContext",
          { browserContextId: state.browserContextId },
          undefined,
          2_000,
        ).catch(() => undefined);
      }
      state.cdp.close();
    }
    state.pages.clear();
    if (state.previewServer) {
      await state.previewServer.close().catch(() => undefined);
      state.previewServer = undefined;
    }
    if (state.launched) {
      await state.launched.close().catch(() => undefined);
      state.launched = undefined;
    }
  }
}

function normalizeRef(raw: string | undefined): string {
  const cleaned = raw?.trim().replace(/^@/, "");
  if (!cleaned || !/^e\d{1,4}$/.test(cleaned)) {
    throw new Error(`元素引用 ref 无效：${String(raw ?? "")}（请使用 browser_snapshot 返回的 @e1、@e2 等引用）。`);
  }
  return cleaned;
}

function buildLocateRefScript(ref: string): string {
  return `(() => {
    const findByRef = (root) => {
      const hit = root.querySelector('[data-di-ref="${ref}"]');
      if (hit) return hit;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const nested = findByRef(el.shadowRoot);
          if (nested) return nested;
        }
      }
      return null;
    };
    const el = findByRef(document);
    if (!el) return { ok: false, error: "页面中找不到引用 @${ref}，请先调用 browser_snapshot 刷新。" };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { ok: false, error: "元素 @${ref} 当前不可见或尺寸为 0。" };
    }
    return {
      ok: true,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    };
  })()`;
}

function buildFillRefScript(ref: string, value: string): string {
  return `(() => {
    const findByRef = (root) => {
      const hit = root.querySelector('[data-di-ref="${ref}"]');
      if (hit) return hit;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const nested = findByRef(el.shadowRoot);
          if (nested) return nested;
        }
      }
      return null;
    };
    const el = findByRef(document);
    if (!el) return { ok: false, error: "页面中找不到引用 @${ref}，请先调用 browser_snapshot 刷新。" };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    const val = ${JSON.stringify(value)};
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (el.isContentEditable) {
      el.textContent = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }
    return { ok: false, error: "元素 @${ref} 不是可输入的表单或可编辑区域。" };
  })()`;
}

function buildSelectRefScript(ref: string, value: string): string {
  return `(() => {
    const findByRef = (root) => {
      const hit = root.querySelector('[data-di-ref="${ref}"]');
      if (hit) return hit;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const nested = findByRef(el.shadowRoot);
          if (nested) return nested;
        }
      }
      return null;
    };
    const el = findByRef(document);
    if (!el) return { ok: false, error: "页面中找不到引用 @${ref}，请先调用 browser_snapshot 刷新。" };
    if (el.tagName.toLowerCase() !== "select") {
      return { ok: false, error: "元素 @${ref} 不是下拉选择框 (<select>)。" };
    }
    const target = ${JSON.stringify(value)};
    const idx = Array.from(el.options).findIndex((opt) => opt.value === target || opt.text.trim() === target);
    if (idx === -1) {
      return { ok: false, error: "在 @${ref} 中找不到选项：" + target };
    }
    el.selectedIndex = idx;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, chosen: el.options[idx]?.text?.trim() || target };
  })()`;
}
