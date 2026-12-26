import { stdin, stdout } from "node:process";

export interface TtySelectOption {
  value: string;
  label: string;
  description?: string;
}

export interface TtySelectOptions {
  title: string;
  options: readonly TtySelectOption[];
  defaultValue?: string;
  searchable?: boolean;
  pageSize?: number;
  allowCustomInput?: boolean;
}

const NON_CHAT_MODEL_PATTERN = /(?:^|[-_/])(tts|image|img|audio|whisper|embedding|embed|moderation|realtime|speech|transcribe|dall-e|banana|sora|veo|imagen)(?:$|[-_/0-9])/i;

/** 将自动发现的模型排序：常规对话/编程模型排前，tts/image/embedding 等专用模型降权排后。 */
export function sortDiscoveredModels<T extends { id: string; name?: string }>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => {
    const aNonChat = NON_CHAT_MODEL_PATTERN.test(a.id) ? 1 : 0;
    const bNonChat = NON_CHAT_MODEL_PATTERN.test(b.id) ? 1 : 0;
    if (aNonChat !== bNonChat) return aNonChat - bNonChat;
    return a.id.localeCompare(b.id);
  });
}

/** 根据多词子串（大小写不敏感）过滤选项列表，支持按空格拆词匹配。 */
export function filterSelectOptions(
  options: readonly TtySelectOption[],
  query: string,
): TtySelectOption[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...options];
  const terms = trimmed.split(/\s+/).filter(Boolean);
  return options.filter((option) => {
    const haystack = `${option.value} ${option.label} ${option.description ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function sanitizeSingleLine(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\r\n\t]+/g, " ");
}

function charWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return 0;
  // 常见全角 / CJK / 宽 Emoji 区间占 2 列；↑↓←→❯…—·✔× 等 BMP 标点符号占 1 列
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3040 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function truncatePlain(text: string, maxCols: number): string {
  const clean = sanitizeSingleLine(text);
  if (maxCols <= 4) return clean.slice(0, Math.max(1, maxCols));
  let width = 0;
  let result = "";
  for (const ch of clean) {
    const w = charWidth(ch);
    if (width + w > maxCols - 1) return `${result}…`;
    width += w;
    result += ch;
  }
  return result;
}

/** 将可能包含多个粘包按键或粘贴文本的 chunk 拆分为按键事件流。 */
function tokenizeTtyChunk(chunk: string): string[] {
  const stripped = chunk.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
  const tokens: string[] = [];
  let i = 0;
  while (i < stripped.length) {
    if (stripped[i] === "\x1b") {
      if (i + 1 < stripped.length && (stripped[i + 1] === "[" || stripped[i + 1] === "O")) {
        let j = i + 2;
        while (j < stripped.length && !/[@-~]/.test(stripped[j]!)) j += 1;
        if (j < stripped.length) j += 1;
        tokens.push(stripped.slice(i, j));
        i = j;
        continue;
      }
      // 消费 Alt/Option+键 双字节转义序列（如 \x1b\x7f / \x1bb），避免被误判为单独 Esc 取消
      if (i + 1 < stripped.length && stripped[i + 1] !== "\x1b") {
        tokens.push(stripped.slice(i, i + 2));
        i += 2;
        continue;
      }
      tokens.push("\x1b");
      i += 1;
      continue;
    }
    const cp = stripped.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    tokens.push(stripped.slice(i, i + len));
    i += len;
  }
  return tokens;
}

/**
 * 零依赖 ANSI 交互式终端选择器：
 * - ↑/↓（及 Ctrl+P/Ctrl+N）移动光标，←/→ 或 PageUp/PageDown 翻页；
 * - searchable=true 时可直接打字实时模糊搜索，Backspace 删除，Ctrl+U 清空；
 * - Enter 确认当前高亮项（allowCustomInput=true 且无匹配时直接提交输入文本）；
 * - Ctrl+C 或 Esc 取消并恢复终端状态。
 */
export async function runTtySelect(config: TtySelectOptions): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("当前输入不是交互终端，无法启动方向键选择器。");
  }
  if (config.options.length === 0) {
    throw new Error("选项列表为空。");
  }

  const useColor = !process.env.NO_COLOR;
  const c = (code: string, text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

  const searchable = Boolean(config.searchable);
  const pageSize = Math.max(4, Math.min(config.pageSize ?? 10, 18));
  let query = "";
  let filtered = filterSelectOptions(config.options, query);
  let selectedIndex = Math.max(
    0,
    config.defaultValue ? filtered.findIndex((o) => o.value === config.defaultValue) : 0,
  );
  let renderedLines = 0;

  const render = (finalized?: { label: string; cancelled?: boolean }) => {
    const cols = Math.max(16, stdout.columns || 80);
    if (renderedLines > 0) {
      stdout.write(`\x1b[${renderedLines}A\x1b[J`);
    }
    if (finalized !== undefined) {
      const icon = finalized.cancelled ? c("33", "×") : c("32", "✔");
      const val = finalized.cancelled ? c("2", sanitizeSingleLine(finalized.label)) : c("36", sanitizeSingleLine(finalized.label));
      stdout.write(`${icon} ${c("1", sanitizeSingleLine(config.title))} ${c("2", "·")} ${val}\n`);
      renderedLines = 0;
      return;
    }

    const lines: string[] = [];
    const hint = searchable
      ? "↑/↓ 选择 · ←/→ 翻页 · 直接输入过滤 · Enter 确认"
      : "↑/↓ 选择 · Enter 确认";
    const headerPlain = truncatePlain(`${config.title} (${hint})`, cols - 3);
    const splitAt = headerPlain.indexOf(" (");
    const headerFormatted = splitAt > 0
      ? `${c("36", "?")} ${c("1", headerPlain.slice(0, splitAt))}${c("2", headerPlain.slice(splitAt))}`
      : `${c("36", "?")} ${c("1", headerPlain)}`;
    lines.push(headerFormatted);

    if (searchable) {
      const searchPlain = query
        ? `搜索：${query}（${filtered.length}/${config.options.length}）`
        : `搜索：直接输入关键词过滤（共 ${config.options.length} 项）`;
      lines.push(`  ${c("36", truncatePlain(searchPlain, cols - 4))}`);
    }

    if (filtered.length === 0) {
      const emptyPlain = config.allowCustomInput && query.trim()
        ? `未匹配列表项，按 Enter 将直接使用 "${query.trim()}"`
        : "无匹配项，按 Backspace 修改关键词";
      lines.push(`  ${c("33", truncatePlain(emptyPlain, cols - 4))}`);
    } else {
      const clampedIndex = Math.min(selectedIndex, filtered.length - 1);
      selectedIndex = clampedIndex;
      const half = Math.floor(pageSize / 2);
      const maxStart = Math.max(0, filtered.length - pageSize);
      const start = Math.max(0, Math.min(clampedIndex - half, maxStart));
      const end = Math.min(filtered.length, start + pageSize);

      if (start > 0) {
        lines.push(`  ${c("2", `↑ 上方还有 ${start} 项`)}`);
      }
      for (let i = start; i < end; i++) {
        const opt = filtered[i]!;
        const active = i === clampedIndex;
        const labelPlain = truncatePlain(opt.label, cols - 6);
        const labelW = [...labelPlain].reduce((sum, ch) => sum + charWidth(ch), 0);
        const descSpace = cols - 8 - labelW;
        const descPlain = opt.description && descSpace >= 8
          ? `  ${truncatePlain(opt.description, descSpace)}`
          : "";
        if (active) {
          lines.push(`  ${c("36", "❯")} ${c("36;1", labelPlain)}${descPlain ? c("2", descPlain) : ""}`);
        } else {
          lines.push(`    ${labelPlain}${descPlain ? c("2", descPlain) : ""}`);
        }
      }
      const remaining = filtered.length - end;
      if (remaining > 0) {
        lines.push(`  ${c("2", `↓ 下方还有 ${remaining} 项`)}`);
      }
    }

    stdout.write(`${lines.join("\n")}\n`);
    renderedLines = lines.length;
  };

  let cursorHidden = false;
  let rawEnabled = false;
  try {
    stdout.write("\x1b[?25l");
    cursorHidden = true;
    stdin.setRawMode(true);
    rawEnabled = true;
    stdin.resume();
    stdin.setEncoding("utf8");
    render();

    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, value?: string, label?: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        render(err ? { label: "已取消", cancelled: true } : { label: label ?? value ?? "" });
        if (err) reject(err);
        else resolve(value!);
      };

      const move = (delta: number) => {
        if (filtered.length === 0) return;
        selectedIndex = (selectedIndex + delta + filtered.length) % filtered.length;
        render();
      };

      const pageMove = (delta: number) => {
        if (filtered.length === 0) return;
        selectedIndex = Math.max(0, Math.min(filtered.length - 1, selectedIndex + delta));
        render();
      };

      const updateQuery = (nextQuery: string) => {
        query = nextQuery;
        filtered = filterSelectOptions(config.options, query);
        selectedIndex = 0;
        render();
      };

      const handleToken = (token: string): boolean => {
        if (token === "\u0003") {
          finish(new Error("已取消选择。"));
          return true;
        }
        if (token === "\r" || token === "\n") {
          if (filtered.length > 0) {
            const picked = filtered[selectedIndex]!;
            finish(undefined, picked.value, picked.label);
            return true;
          }
          if (config.allowCustomInput && query.trim()) {
            const custom = query.trim();
            finish(undefined, custom, custom);
            return true;
          }
          return false;
        }
        if (token === "\u001b") {
          if (searchable && query) {
            updateQuery("");
            return false;
          }
          finish(new Error("已取消选择。"));
          return true;
        }
        if (token === "\x1b[A" || token === "\x1bOA" || token === "\u0010") {
          move(-1);
          return false;
        }
        if (token === "\x1b[B" || token === "\x1bOB" || token === "\u000e") {
          move(1);
          return false;
        }
        if (token === "\x1b[5~" || token === "\x1b[D" || token === "\x1bOD") {
          pageMove(-pageSize);
          return false;
        }
        if (token === "\x1b[6~" || token === "\x1b[C" || token === "\x1bOC") {
          pageMove(pageSize);
          return false;
        }
        if (token.startsWith("\x1b")) return false;

        if (!searchable) {
          if (token === "k") { move(-1); return false; }
          if (token === "j") { move(1); return false; }
          const num = Number(token);
          if (Number.isInteger(num) && num >= 1 && num <= filtered.length) {
            selectedIndex = num - 1;
            const picked = filtered[selectedIndex]!;
            finish(undefined, picked.value, picked.label);
            return true;
          }
          return false;
        }

        if (token === "\u0015") {
          updateQuery("");
          return false;
        }
        if (token === "\u007f" || token === "\b") {
          if (query.length > 0) {
            const chars = Array.from(query);
            chars.pop();
            updateQuery(chars.join(""));
          }
          return false;
        }
        if (token >= " " && token !== "\u007f") {
          updateQuery(query + token);
        }
        return false;
      };

      const onData = (chunk: string) => {
        for (const token of tokenizeTtyChunk(chunk)) {
          if (handleToken(token)) return;
        }
      };

      const onEnd = () => finish(new Error("已取消选择。"));
      const onError = (error: Error) => finish(error);
      const onSignal = () => finish(new Error("已取消选择。"));

      const cleanup = () => {
        stdin.off("data", onData);
        stdin.off("end", onEnd);
        stdin.off("close", onEnd);
        stdin.off("error", onError);
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      };
      stdin.on("data", onData);
      stdin.once("end", onEnd);
      stdin.once("close", onEnd);
      stdin.once("error", onError);
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
    });
  } finally {
    if (rawEnabled) {
      try { stdin.setRawMode(false); } catch { /* ignore */ }
    }
    stdin.pause();
    if (cursorHidden) {
      try { stdout.write("\x1b[?25h"); } catch { /* ignore */ }
    }
  }
}
