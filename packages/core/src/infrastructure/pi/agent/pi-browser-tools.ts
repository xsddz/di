/**
 * Pi 浏览器自定义工具集（仅在启用浏览器能力时注入）：
 * - browser_open：打开网页或工作区本地 HTML 文件（经隔离本地预览服务，禁止 file://）；
 * - browser_snapshot：获取低 Token 交互元素引用 (@e1/@e2…) 与正文摘要；
 * - browser_act：按引用执行 click/fill/press/select/scroll/wait/back/forward；
 * - browser_screenshot：截图落盘至 ~/workspace/screenshots/，同时供视觉模型直接查看；
 * - browser_eval：在当前页面执行短超时 JS 提取结构化信息。
 */
import { Type } from "typebox";
import type { BrowserPort } from "../../../ports/browser/browser.js";
import { defineTool, type ImageContent, type ToolDefinition } from "../sdk/pi-sdk.js";

export interface PiBrowserToolsOptions {
  browser: BrowserPort;
  userId: string;
  scopeKey: string;
  supportsVision: () => boolean;
  isImagesBlocked: () => boolean;
}

export function createPiBrowserTools(options: PiBrowserToolsOptions): ToolDefinition[] {
  const { browser, userId, scopeKey } = options;

  const openTool = defineTool({
    name: "browser_open",
    label: "Browser open",
    description:
      "Open a web page (http:// or https://) or preview a local HTML file inside the user's workspace (pass a workspace-relative path such as demo.html or dist/index.html; never use file://). Returns the page title, address, and a compact interactive snapshot with @eN element refs.",
    promptSnippet: "Open a web URL or preview a workspace HTML file in headless Chromium",
    promptGuidelines: [
      "Use browser_open with an http(s):// URL for web pages, or a workspace-relative path (e.g. demo.html, dist/index.html) to preview local HTML you created in the workspace. Never use file://.",
      "Use the @eN element refs from the returned snapshot with browser_act instead of guessing CSS selectors.",
      "To inspect visual layout or send a screenshot to the user, call browser_screenshot; if the user asked to receive the screenshot image in chat, then call deliver_file with the saved workspace-relative path.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description: "Full http(s):// URL or workspace-relative HTML file path (e.g. demo.html or dist/index.html)",
      }),
      waitUntil: Type.Optional(
        Type.Union([Type.Literal("load"), Type.Literal("domcontentloaded")], {
          description: "Navigation wait condition (default: load)",
        }),
      ),
    }),
    execute: async (_toolCallId, params) => {
      const result = await browser.open(userId, scopeKey, params.url, {
        waitUntil: params.waitUntil,
      });
      const header = result.workspaceFile
        ? `已打开工作区页面：${result.workspaceFile}\n\n`
        : "";
      return {
        content: [{ type: "text", text: `${header}${result.snapshot.formatted}` }],
        details: {
          url: result.url,
          title: result.title,
          workspaceFile: result.workspaceFile,
          elementCount: result.snapshot.elements.length,
        },
      };
    },
  });

  const snapshotTool = defineTool({
    name: "browser_snapshot",
    label: "Browser snapshot",
    description:
      "Capture a compact snapshot of the currently open browser page, including interactive element refs (@e1, @e2, ...) and readable text excerpt.",
    promptSnippet: "Inspect current browser page interactive elements and text",
    parameters: Type.Object({
      mode: Type.Optional(
        Type.Union([Type.Literal("interactive"), Type.Literal("text")], {
          description: "interactive (default, lists @eN controls + excerpt) or text (longer readable body)",
        }),
      ),
      maxChars: Type.Optional(
        Type.Number({
          description: "Maximum characters to return (1000-24000, default 10000)",
        }),
      ),
    }),
    execute: async (_toolCallId, params) => {
      const snapshot = await browser.snapshot(userId, scopeKey, {
        mode: params.mode,
        maxChars: params.maxChars,
      });
      return {
        content: [{ type: "text", text: snapshot.formatted }],
        details: {
          url: snapshot.url,
          title: snapshot.title,
          elementCount: snapshot.elements.length,
          truncated: snapshot.truncated,
        },
      };
    },
  });

  const actTool = defineTool({
    name: "browser_act",
    label: "Browser act",
    description:
      "Interact with the current browser page: click, fill, select, press key, scroll, wait, back, or forward. Pass element ref (e.g. e1 or @e1) from browser_snapshot for click/fill/select.",
    promptSnippet: "Click, fill, select, press keys, or scroll on the active page",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("click"),
        Type.Literal("fill"),
        Type.Literal("press"),
        Type.Literal("select"),
        Type.Literal("scroll"),
        Type.Literal("wait"),
        Type.Literal("back"),
        Type.Literal("forward"),
      ]),
      ref: Type.Optional(Type.String({ description: "Element ref from snapshot, e.g. e1 or @e1 (for click/fill/select)" })),
      value: Type.Optional(Type.String({ description: "Text to fill, option to select, or key name to press (e.g. Enter, Escape, Tab)" })),
      direction: Type.Optional(
        Type.Union([Type.Literal("up"), Type.Literal("down"), Type.Literal("top"), Type.Literal("bottom")], {
          description: "Scroll direction (for scroll)",
        }),
      ),
      amount: Type.Optional(Type.Number({ description: "Scroll pixels or wait milliseconds (50-10000)" })),
    }),
    execute: async (_toolCallId, params) => {
      const result = await browser.act(userId, scopeKey, {
        action: params.action,
        ref: params.ref,
        value: params.value,
        direction: params.direction,
        amount: params.amount,
      });
      return {
        content: [{ type: "text", text: `${result.summary}\n\n${result.snapshot.formatted}` }],
        details: {
          url: result.url,
          title: result.title,
          summary: result.summary,
        },
      };
    },
  });

  const screenshotTool = defineTool({
    name: "browser_screenshot",
    label: "Browser screenshot",
    description:
      "Capture a PNG screenshot of the active browser page and save it under the user's workspace (default: screenshots/<timestamp>-<slug>.png). Also returns the image directly for visual inspection when the current model supports vision. If the user asked to receive the screenshot in chat, follow up with deliver_file using the returned relativePath.",
    promptSnippet: "Capture a screenshot of the active browser page into the user workspace",
    parameters: Type.Object({
      fullPage: Type.Optional(Type.Boolean({ description: "Capture full scrollable page (clamped to safe max height; default false)" })),
      filename: Type.Optional(Type.String({ description: "Optional workspace-relative filename or path (e.g. demo.png or screenshots/home.png)" })),
    }),
    execute: async (_toolCallId, params) => {
      const result = await browser.screenshot(userId, scopeKey, {
        fullPage: params.fullPage,
        filename: params.filename,
      });
      const summary = [
        `截图已保存：${result.relativePath}`,
        `页面：${result.title || "（无标题）"}（${result.url}）`,
        `尺寸：${result.width}x${result.height}${result.fullPage ? "（整页）" : "（视口）"} · ${Math.max(1, Math.round(result.bytes / 1024))} KB`,
        `提示：如用户要求把截图发到聊天窗口，请调用 deliver_file("${result.relativePath}")。`,
      ].join("\n");

      const content: Array<{ type: "text"; text: string } | ImageContent> = [
        { type: "text", text: summary },
      ];
      if (result.previewImage && options.supportsVision() && !options.isImagesBlocked()) {
        content.push({
          type: "image",
          data: result.previewImage.data,
          mimeType: result.previewImage.mimeType,
        });
      }

      return {
        content,
        details: {
          relativePath: result.relativePath,
          url: result.url,
          title: result.title,
          width: result.width,
          height: result.height,
          bytes: result.bytes,
          fullPage: result.fullPage,
        },
      };
    },
  });

  const evalTool = defineTool({
    name: "browser_eval",
    label: "Browser evaluate JS",
    description:
      "Evaluate a JavaScript expression or short script body in the active browser page context to extract structured data cleanly in one step.",
    promptSnippet: "Run a short JavaScript expression in the active browser page",
    parameters: Type.Object({
      script: Type.String({ description: "JavaScript expression or async body returning JSON-serializable data" }),
    }),
    execute: async (_toolCallId, params) => {
      const result = await browser.evaluate(userId, scopeKey, params.script);
      return {
        content: [{ type: "text", text: `页面：${result.title || "（无标题）"}（${result.url}）\n\n${result.resultText}` }],
        details: {
          url: result.url,
          title: result.title,
          truncated: result.truncated,
        },
      };
    },
  });

  return [openTool, snapshotTool, actTool, screenshotTool, evalTool];
}
