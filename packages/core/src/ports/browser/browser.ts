/**
 * BrowserPort：内核与可选浏览器自动化引擎之间的稳定端口。
 *
 * 设计约束：
 * - 零 pi SDK 依赖、零 Playwright/Chromium 外部包依赖；
 * - 仅暴露精简高信噪比操作（open / snapshot / act / screenshot / evaluate / closeUser / shutdown）；
 * - 支持本机无头模式（local，在 os-user 下随降权 Worker 运行于用户真实 UID）与远程 CDP 模式（remote，
 *   由控制面按用户隔离 BrowserContext，不向 Worker 暴露远程鉴权凭据）。
 */

export type BrowserMode = "local" | "remote";

export interface BrowserViewport {
  width: number;
  height: number;
}

export interface BrowserConfig {
  /** 是否默认对所有会话开启浏览器工具（可被渠道实例级 browserEnabled 覆盖）。 */
  enabled: boolean;
  /** local：按需拉起宿主机无头 Chromium；remote：连接远端 CDP 端点。 */
  mode: BrowserMode;
  /** local 模式可选：显式指定 Chromium/Chrome 可执行文件路径；留空自动探测。 */
  executablePath?: string;
  /** remote 模式必填：远程 CDP 端点（ws://、wss://、http:// 或 https://）。 */
  cdpUrl?: string;
  /** 运行期解析的远程 CDP 鉴权令牌（来源于 daemon.env，绝不写入 service.json，也不下发给降权 Worker）。 */
  cdpAuthToken?: string;
  /** 浏览器进程空闲自动关闭时间（毫秒，默认 180000 = 3 分钟）。 */
  idleTimeoutMs: number;
  /** 单次页面导航与交互默认超时（毫秒，默认 30000）。 */
  navigationTimeoutMs: number;
  /** 是否允许访问私网/回环地址（默认 false，拦截内网段与云 Metadata；工作区本地 HTML 预览走受限本地静态预览不依赖此项）。 */
  allowPrivateNetwork: boolean;
  /** local 模式下是否持久化用户独立 Profile（~/.cache/di/browser-profile/，默认 true）。 */
  persistProfile: boolean;
  /** 默认视口尺寸（默认 1280x800）。 */
  viewport: BrowserViewport;
  /** 每用户最大保留标签页数（默认 3，超出自动关闭最旧标签）。 */
  maxPagesPerUser?: number;
}

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  enabled: false,
  mode: "local",
  idleTimeoutMs: 3 * 60_000,
  navigationTimeoutMs: 30_000,
  allowPrivateNetwork: false,
  persistProfile: true,
  viewport: { width: 1280, height: 800 },
  maxPagesPerUser: 3,
};

export interface BrowserOpenOptions {
  waitUntil?: "load" | "domcontentloaded";
  timeoutMs?: number;
}

export interface BrowserSnapshotOptions {
  /** interactive：紧凑可交互元素列表 + 简要正文；text：以页面可读正文为主。 */
  mode?: "interactive" | "text";
  maxChars?: number;
}

export type BrowserActionType =
  | "click"
  | "fill"
  | "press"
  | "select"
  | "scroll"
  | "wait"
  | "back"
  | "forward";

export interface BrowserActInput {
  action: BrowserActionType;
  /** 来自最近一次快照的元素引用（如 "e1" 或 "@e1"）。 */
  ref?: string;
  /** fill 的文本、press 的按键名（如 Enter/Escape/Tab）或 select 的选项值/文本。 */
  value?: string;
  /** scroll 方向。 */
  direction?: "up" | "down" | "top" | "bottom";
  /** scroll 像素数或 wait 毫秒数。 */
  amount?: number;
  timeoutMs?: number;
}

export interface BrowserScreenshotOptions {
  fullPage?: boolean;
  /** 工作区相对文件名或相对路径；省略时自动保存到 screenshots/<timestamp>-<slug>.png。 */
  filename?: string;
  /** 输出给多模态模型的图片格式（磁盘落盘默认 PNG；若体积过大时自动压缩为 JPEG 传给模型）。 */
  format?: "png" | "jpeg";
}

export interface BrowserEvalOptions {
  timeoutMs?: number;
  maxChars?: number;
}

export interface BrowserElementRef {
  ref: string;
  role: string;
  name: string;
  value?: string;
  href?: string;
  disabled?: boolean;
}

export interface BrowserSnapshotResult {
  url: string;
  title: string;
  scroll: {
    y: number;
    viewportHeight: number;
    documentHeight: number;
  };
  elements: BrowserElementRef[];
  textExcerpt: string;
  truncated: boolean;
  /** 面向模型的紧凑格式化文本表示。 */
  formatted: string;
}

export interface BrowserOpenResult {
  url: string;
  title: string;
  /** 若打开的是工作区本地 HTML 文件，返回对应的工作区相对路径。 */
  workspaceFile?: string;
  snapshot: BrowserSnapshotResult;
}

export interface BrowserActionResult {
  url: string;
  title: string;
  summary: string;
  snapshot: BrowserSnapshotResult;
}

export interface BrowserScreenshotResult {
  url: string;
  title: string;
  /** 相对于用户 workspace 的路径（可直接交给 deliver_file 发送给用户）。 */
  relativePath: string;
  bytes: number;
  width: number;
  height: number;
  fullPage: boolean;
  /** 可选：供支持视觉的模型直接查看的压缩后图片内容（base64）。 */
  previewImage?: {
    data: string;
    mimeType: "image/png" | "image/jpeg";
  };
}

export interface BrowserEvalResult {
  url: string;
  title: string;
  resultText: string;
  truncated: boolean;
}

export interface BrowserDiagnosticInfo {
  mode: BrowserMode;
  available: boolean;
  executablePath?: string;
  version?: string;
  cdpUrl?: string;
  hasCjkFonts?: boolean;
  warnings: string[];
  error?: string;
}

/** 稳定浏览器执行端口；隔离具体 CDP、Chromium 进程与工作区本地预览服务。 */
export interface BrowserPort {
  /**
   * 打开网页或用户工作区本地 HTML 文件：
   * - `http://` / `https://`：经 URL 与私网安全策略校验后打开；
   * - 工作区相对路径（如 `demo.html`、`dist/index.html`）或 `workspace://...`：通过隔离的本地工作区静态预览服务打开。
   */
  open(userId: string, scopeKey: string, target: string, options?: BrowserOpenOptions): Promise<BrowserOpenResult>;
  snapshot(userId: string, scopeKey: string, options?: BrowserSnapshotOptions): Promise<BrowserSnapshotResult>;
  act(userId: string, scopeKey: string, input: BrowserActInput): Promise<BrowserActionResult>;
  screenshot(userId: string, scopeKey: string, options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult>;
  evaluate(userId: string, scopeKey: string, script: string, options?: BrowserEvalOptions): Promise<BrowserEvalResult>;
  closeUser(userId: string): Promise<void>;
  shutdown(): Promise<void>;
}
