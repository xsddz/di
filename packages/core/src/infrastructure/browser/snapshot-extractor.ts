/**
 * 页面紧凑快照提取与格式化：
 * - 在页面内遍历可见可交互元素（含开放 Shadow DOM），分配短期引用 data-di-ref="e1".."e120"；
 * - 提取精简页面正文与滚动进度，按字节/字符上限严格截断，大幅降低 LLM 上下文 Token 消耗。
 */
import type { BrowserElementRef, BrowserSnapshotResult } from "../../ports/browser/browser.js";

const DEFAULT_MAX_SNAPSHOT_CHARS = 10_000;
const MAX_INTERACTIVE_ELEMENTS = 120;

export interface RawPageSnapshotPayload {
  url: string;
  title: string;
  scroll: { y: number; viewportHeight: number; documentHeight: number };
  elements: BrowserElementRef[];
  textExcerpt: string;
}

/** 构造在页面中执行的只读标注脚本（仅写入临时 data-di-ref 属性供 browser_act 精准定位）。 */
export function buildSnapshotScript(options: { mode?: "interactive" | "text"; maxTextChars?: number } = {}): string {
  const mode = options.mode === "text" ? "text" : "interactive";
  const maxTextChars = Math.max(500, Math.min(20_000, options.maxTextChars ?? (mode === "text" ? 9_000 : 3_500)));

  return `(() => {
    const MAX_ELEMENTS = ${MAX_INTERACTIVE_ELEMENTS};
    const MAX_TEXT = ${maxTextChars};
    const MODE = ${JSON.stringify(mode)};

    const clean = (s, limit = 120) => {
      if (!s) return "";
      const norm = String(s).replace(/\\s+/g, " ").trim();
      return norm.length > limit ? norm.slice(0, limit) + "…" : norm;
    };

    const isVisible = (el) => {
      if (!(el instanceof Element)) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
        return false;
      }
      if (el.getAttribute("aria-hidden") === "true") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const interactiveRoles = new Set([
      "button", "link", "textbox", "searchbox", "checkbox", "radio",
      "combobox", "listbox", "option", "menuitem", "tab", "switch", "slider",
    ]);

    const inferRole = (el) => {
      const ariaRole = (el.getAttribute("role") || "").trim().toLowerCase();
      if (ariaRole && interactiveRoles.has(ariaRole)) return ariaRole;
      const tag = el.tagName.toLowerCase();
      if (tag === "a" && el.hasAttribute("href")) return "link";
      if (tag === "button") return "button";
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "input") {
        const type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "hidden") return "";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        if (type === "submit" || type === "button" || type === "reset") return "button";
        return "textbox";
      }
      if (el.isContentEditable) return "textbox";
      if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && Number(el.getAttribute("tabindex")) >= 0)) {
        return "button";
      }
      return "";
    };

    const accessibleName = (el) => {
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel) return clean(ariaLabel, 100);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const joined = labelledBy
          .split(/\\s+/)
          .map((id) => document.getElementById(id)?.innerText || "")
          .join(" ");
        if (joined.trim()) return clean(joined, 100);
      }
      if (el.id) {
        const label = document.querySelector(\`label[for="\${CSS.escape(el.id)}"]\`);
        if (label?.textContent) return clean(label.textContent, 100);
      }
      const placeholder = el.getAttribute("placeholder");
      const title = el.getAttribute("title");
      const alt = el.getAttribute("alt");
      const text = el.innerText || el.textContent || "";
      if (el.tagName.toLowerCase() === "input") {
        const type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "submit" || type === "button" || type === "reset") {
          return clean(el.getAttribute("value") || title || ariaLabel || type, 100);
        }
        return clean(placeholder || el.getAttribute("name") || title || "", 100);
      }
      return clean(text || placeholder || title || alt || "", 100);
    };

    // 清理旧标注并扫描当前 DOM（含开放 Shadow DOM）
    const collectNodes = (root, out) => {
      const all = root.querySelectorAll("*");
      for (const el of all) {
        if (el.hasAttribute("data-di-ref")) el.removeAttribute("data-di-ref");
        out.push(el);
        if (el.shadowRoot) collectNodes(el.shadowRoot, out);
      }
    };

    const allNodes = [];
    if (document.documentElement) collectNodes(document, allNodes);

    const elements = [];
    if (MODE === "interactive") {
      let seq = 0;
      for (const el of allNodes) {
        if (elements.length >= MAX_ELEMENTS) break;
        const role = inferRole(el);
        if (!role) continue;
        if (!isVisible(el)) continue;
        seq += 1;
        const ref = "e" + seq;
        el.setAttribute("data-di-ref", ref);
        const name = accessibleName(el);
        const tag = el.tagName.toLowerCase();
        let value;
        if (tag === "input" || tag === "textarea") {
          const type = (el.getAttribute("type") || "text").toLowerCase();
          if (type === "password") {
            value = el.value ? "***" : "";
          } else if (type === "checkbox" || type === "radio") {
            value = el.checked ? "checked" : "unchecked";
          } else if (type !== "submit" && type !== "button" && type !== "reset") {
            value = clean(el.value || "", 80);
          }
        } else if (tag === "select") {
          const opt = el.options?.[el.selectedIndex];
          value = clean(opt?.text || el.value || "", 80);
        }
        const href = tag === "a" ? clean(el.getAttribute("href") || "", 120) : undefined;
        const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
        elements.push({
          ref,
          role,
          name: name || ("<" + tag + ">"),
          ...(value !== undefined && value !== "" ? { value } : {}),
          ...(href ? { href } : {}),
          ...(disabled ? { disabled: true } : {}),
        });
      }
    }

    const rawText = (document.body?.innerText || document.documentElement?.innerText || "")
      .replace(/[ \\t]+/g, " ")
      .replace(/\\n{3,}/g, "\\n\\n")
      .trim();

    return {
      url: String(location.href || ""),
      title: clean(document.title || "", 200),
      scroll: {
        y: Math.round(window.scrollY || 0),
        viewportHeight: Math.round(window.innerHeight || 0),
        documentHeight: Math.round(Math.max(
          document.body?.scrollHeight || 0,
          document.documentElement?.scrollHeight || 0,
        )),
      },
      elements,
      textExcerpt: rawText.slice(0, MAX_TEXT),
    };
  })()`;
}

/** 将快照结构格式化为面向模型的低 Token 紧凑文本。 */
export function formatBrowserSnapshot(
  raw: RawPageSnapshotPayload,
  options: { mode?: "interactive" | "text"; maxChars?: number; displayUrl?: string } = {},
): BrowserSnapshotResult {
  const maxChars = Math.max(1_000, Math.min(24_000, options.maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS));
  const shownUrl = options.displayUrl ?? raw.url;
  const { y, viewportHeight, documentHeight } = raw.scroll;
  const pct = documentHeight > 0 ? Math.min(100, Math.round(((y + viewportHeight) / documentHeight) * 100)) : 100;

  const lines: string[] = [
    `页面标题：${raw.title || "（无标题）"}`,
    `当前地址：${shownUrl}`,
    `视口滚动：y=${y}px / 总高 ${documentHeight}px（已浏览约 ${pct}%）`,
  ];

  if (options.mode !== "text" && raw.elements.length > 0) {
    lines.push("", `可交互元素（共 ${raw.elements.length} 项，可用 ref 传给 browser_act）：`);
    for (const el of raw.elements) {
      const extras: string[] = [];
      if (el.value) extras.push(`value=${JSON.stringify(el.value)}`);
      if (el.href) extras.push(`href=${JSON.stringify(el.href)}`);
      if (el.disabled) extras.push("disabled");
      const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
      lines.push(`  [@${el.ref}] ${el.role} ${JSON.stringify(el.name)}${suffix}`);
    }
  }

  if (raw.textExcerpt) {
    lines.push("", "页面文本摘要：", raw.textExcerpt);
  }

  let formatted = lines.join("\n");
  let truncated = false;
  if (formatted.length > maxChars) {
    formatted = `${formatted.slice(0, maxChars).trimEnd()}\n\n[...快照已按 ${maxChars} 字符截断；可滚动或使用 browser_snapshot(mode="text") / browser_eval 查看更多]`;
    truncated = true;
  }

  return {
    url: shownUrl,
    title: raw.title,
    scroll: raw.scroll,
    elements: raw.elements,
    textExcerpt: raw.textExcerpt,
    truncated,
    formatted,
  };
}
