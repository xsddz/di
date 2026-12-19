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
  customPromptHint?: string;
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

function truncateLine(text: string, maxCols: number): string {
  if (maxCols <= 8) return text;
  // 粗略按中文宽字符占 2 列估算，避免终端自动折行破坏 ANSI 重绘行数
  let width = 0;
  let result = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const chWidth = code > 0xff ? 2 : 1;
    if (width + chWidth > maxCols - 1) {
      return `${result}…`;
    }
    width += chWidth;
    result += ch;
  }
  return result;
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

  const searchable = Boolean(config.searchable);
  const pageSize = Math.max(4, Math.min(config.pageSize ?? 12, 20));
  let query = "";
  let filtered = filterSelectOptions(config.options, query);
  let selectedIndex = Math.max(
    0,
    config.defaultValue ? filtered.findIndex((o) => o.value === config.defaultValue) : 0,
  );
  let renderedLines = 0;

  const render = (finalized?: string) => {
    const cols = Math.max(40, stdout.columns || 80);
    if (renderedLines > 0) {
      // 上移到上次渲染起点并清除到底部
      stdout.write(`\x1b[${renderedLines}A\x1b[J`);
    }
    if (finalized !== undefined) {
      stdout.write(`${config.title}: \x1b[32m${finalized}\x1b[0m\n`);
      renderedLines = 0;
      return;
    }

    const lines: string[] = [];
    const hint = searchable
      ? "↑/↓ 选择 · ←/→ 翻页 · 直接输入关键词过滤 · Enter 确认"
      : "↑/↓ 选择 · Enter 确认";
    lines.push(truncateLine(`\x1b[1m${config.title}\x1b[0m \x1b[2m(${hint})\x1b[0m`, cols + 16));

    if (searchable) {
      const searchHint = query
        ? `搜索: ${query}（匹配 ${filtered.length}/${config.options.length}）`
        : `搜索: （输入关键词过滤，共 ${config.options.length} 项）`;
      lines.push(truncateLine(`  \x1b[36m${searchHint}\x1b[0m`, cols + 12));
    }

    if (filtered.length === 0) {
      const emptyMsg = config.allowCustomInput && query.trim()
        ? `  未匹配现有项；按 Enter 将直接使用输入值 "${query.trim()}"`
        : "  （无匹配项，按 Backspace 修改搜索词）";
      lines.push(truncateLine(`\x1b[33m${emptyMsg}\x1b[0m`, cols + 12));
    } else {
      const clampedIndex = Math.min(selectedIndex, filtered.length - 1);
      selectedIndex = clampedIndex;
      const half = Math.floor(pageSize / 2);
      const maxStart = Math.max(0, filtered.length - pageSize);
      const start = Math.max(0, Math.min(clampedIndex - half, maxStart));
      const end = Math.min(filtered.length, start + pageSize);

      if (start > 0) {
        lines.push(`  \x1b[2m↑ 还有 ${start} 项…\x1b[0m`);
      }
      for (let i = start; i < end; i++) {
        const opt = filtered[i]!;
        const active = i === clampedIndex;
        const prefix = active ? "\x1b[36m❯\x1b[0m" : " ";
        const desc = opt.description ? ` — ${opt.description}` : "";
        const rawText = `${opt.label}${desc}`;
        const truncated = truncateLine(rawText, cols - 4);
        lines.push(active ? `  ${prefix} \x1b[36;1m${truncated}\x1b[0m` : `  ${prefix} ${truncated}`);
      }
      const remaining = filtered.length - end;
      if (remaining > 0) {
        lines.push(`  \x1b[2m↓ 还有 ${remaining} 项…\x1b[0m`);
      }
    }

    stdout.write(`${lines.join("\n")}\n`);
    renderedLines = lines.length;
  };

  stdout.write("\x1b[?25l"); // 隐藏光标
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  render();

  try {
    return await new Promise<string>((resolve, reject) => {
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

      const onData = (chunk: string) => {
        // Ctrl+C
        if (chunk === "\u0003") {
          cleanup();
          render("已取消");
          reject(new Error("已取消选择。"));
          return;
        }
        // Enter
        if (chunk === "\r" || chunk === "\n") {
          if (filtered.length > 0) {
            const picked = filtered[selectedIndex]!;
            cleanup();
            render(picked.label);
            resolve(picked.value);
            return;
          }
          if (config.allowCustomInput && query.trim()) {
            const custom = query.trim();
            cleanup();
            render(custom);
            resolve(custom);
            return;
          }
          return;
        }
        // Escape (lone Esc clears query first when searching, otherwise cancels)
        if (chunk === "\u001b") {
          if (searchable && query) {
            updateQuery("");
            return;
          }
          cleanup();
          render("已取消");
          reject(new Error("已取消选择。"));
          return;
        }
        // ANSI arrow & paging keys
        if (chunk === "\x1b[A" || chunk === "\x1bOA" || chunk === "\u0010") { // Up / Ctrl+P
          move(-1);
          return;
        }
        if (chunk === "\x1b[B" || chunk === "\x1bOB" || chunk === "\u000e") { // Down / Ctrl+N
          move(1);
          return;
        }
        if (chunk === "\x1b[5~" || chunk === "\x1b[D" || chunk === "\x1bOD") { // PageUp / Left
          pageMove(-pageSize);
          return;
        }
        if (chunk === "\x1b[6~" || chunk === "\x1b[C" || chunk === "\x1bOC") { // PageDown / Right
          pageMove(pageSize);
          return;
        }
        // Ignore other escape sequences
        if (chunk.startsWith("\x1b")) return;

        if (!searchable) {
          if (chunk === "k") { move(-1); return; }
          if (chunk === "j") { move(1); return; }
          const num = Number(chunk);
          if (Number.isInteger(num) && num >= 1 && num <= filtered.length) {
            selectedIndex = num - 1;
            const picked = filtered[selectedIndex]!;
            cleanup();
            render(picked.label);
            resolve(picked.value);
          }
          return;
        }

        // Searchable input handling
        if (chunk === "\u0015") { // Ctrl+U clear search
          updateQuery("");
          return;
        }
        if (chunk === "\u007f" || chunk === "\b") {
          if (query.length > 0) updateQuery(query.slice(0, -1));
          return;
        }
        // Printable text (supports paste & UTF-8)
        let added = "";
        for (const ch of chunk) {
          if (ch >= " " && ch !== "\u007f") added += ch;
        }
        if (added) {
          updateQuery(query + added);
        }
      };

      const cleanup = () => {
        stdin.off("data", onData);
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write("\x1b[?25h"); // 恢复光标
  }
}
