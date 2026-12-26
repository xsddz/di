import type {
  ActionButton,
  ItemListInteraction,
  MultiPickerInteraction,
  OutgoingMessage,
  RequestInputRequest,
  SecretInputRequest,
  TogglesInteraction,
} from "@di/core";

export const MAX_CARD_MARKDOWN_BYTES = 24_000;
export const MAX_CARD_MARKDOWN_CHARS = MAX_CARD_MARKDOWN_BYTES;
/** 飞书单卡片 JSON 硬上限为 30 KB（30,720 B）；预留安全余量，避免 JSON 转义或状态栏触发 230025。 */
export const MAX_CARD_JSON_BYTES = 28_000;
/** 飞书 Card 2.0 单个 Markdown 组件最多支持 4 个表格，超限会触发 230099 渲染拒绝。 */
export const MAX_CARD_MARKDOWN_TABLES = 4;
/** 飞书渠道本地动作：将回复原文以 Markdown 文件附件发送到原卡片下方（不侵入 Core 协议）。 */
export const FEISHU_EXPORT_REPLY_ACTION = "feishu.export_reply";
/** 飞书单条回复导出 Markdown 原文的 UTF-8 字节上限（与 BoundedReplyExportCache 对齐）。 */
export const MAX_EXPORT_REPLY_ITEM_BYTES = 2 * 1024 * 1024;
const DEFAULT_DISABLED_TIP = "当前操作已结束，如需修改请重新发送命令";

export interface BuildFeishuCardOptions {
  /** 原位置灰锁定所有交互控件，用于历史卡防误触并保留当时状态快照。 */
  disabled?: boolean;
  /** 控件支持 disabled_tips 时的悬浮提示文案。 */
  disabledTip?: string;
  /**
   * 卡片原地更新或恢复时的递增修订号。
   * 写入回调 value 首位（及表单提交按钮 name），避免同卡片重复操作命中 SDK 去重缓存。
   */
  revision?: number;
  /** 在已完成 AI 回复卡片底部右侧渲染「导出 Markdown 文件」纯图标按钮。 */
  showExportReplyButton?: boolean;
}

export interface BuildAuthCardOptions {
  disabled?: boolean;
  statusNote?: string;
  submitLabel?: string;
  cancelLabel?: string;
  /** 认证卡原地刷新时的递增修订号，避免空提交等重试命中 SDK 去重缓存。 */
  revision?: number;
  /** 可选校验提示（如输入为空时的红字提示）。 */
  validationHint?: string;
}

/** 判断消息是否包含仍处于可操作态的交互控件（用于决定是否需要在后续对话时自动置灰）。 */
export function hasActiveInteractiveControls(message: OutgoingMessage): boolean {
  const interaction = message.interaction;
  if (!interaction) return false;
  switch (interaction.type) {
    case "actions":
      return interaction.buttons.some((btn) => btn.action !== "chat.abort" && !btn.disabled);
    case "picker":
      return !interaction.disabled || Boolean(interaction.actions?.some((btn) => !btn.disabled));
    case "multi_picker":
      return !interaction.disabled || Boolean(interaction.actions?.some((btn) => !btn.disabled));
    case "confirmation":
      return !interaction.disabled;
    case "toggles":
      return interaction.items.some((item) => !item.disabled);
    case "item_list":
      return (
        interaction.items.some((entry) => Boolean(entry.actions?.some((btn) => !btn.disabled))) ||
        Boolean(interaction.addPicker && !interaction.addPicker.disabled)
      );
  }
}

interface OpenFence {
  marker: string;
  lang: string;
}

/** 追踪 Markdown 代码围栏开闭状态，供流式截断与超长分卡保持代码块完整。 */
function findOpenFence(text: string): OpenFence | undefined {
  let open: OpenFence | undefined;
  for (const line of text.split("\n")) {
    const match = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const marker = match[1]!;
    const rest = match[2]!.trim();
    if (!open) {
      open = { marker, lang: rest };
    } else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && rest === "") {
      open = undefined;
    }
  }
  return open;
}

/** 按 UTF-8 字节预算安全截断字符串，绝不截断 UTF-16 代理对（Emoji）或超过字节上限。 */
function sliceToUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const cp = text.codePointAt(index)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    index += charLen;
  }
  return text.slice(0, index);
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/;

/** 找出非代码围栏内所有 Markdown 表格的表头起始行索引。 */
function findMarkdownTableStartLines(lines: string[]): number[] {
  const starts: number[] = [];
  let open: OpenFence | undefined;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fenceMatch = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2]!.trim();
      if (!open) open = { marker, lang: rest };
      else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && rest === "") open = undefined;
      i += 1;
      continue;
    }
    if (!open && i + 1 < lines.length && line.includes("|") && TABLE_SEPARATOR_RE.test(lines[i + 1]!)) {
      starts.push(i);
      i += 2;
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return starts;
}

/** 若表格正上方紧邻标题行，将切分点提前到标题之前，避免标题与表格被拆到两张卡。 */
function adjustTableCutLine(lines: string[], tableHeaderLine: number, minLine: number): number {
  let probe = tableHeaderLine - 1;
  while (probe >= minLine && lines[probe]!.trim() === "") probe -= 1;
  if (probe >= minLine && /^#{1,6}\s/.test(lines[probe]!)) {
    return probe;
  }
  return tableHeaderLine;
}

/** 按飞书单 Markdown 组件最多 4 个表格的限制切分正文，保留完整表格不截断。 */
function splitByTableLimit(text: string, maxTables = MAX_CARD_MARKDOWN_TABLES): string[] {
  const lines = text.split("\n");
  const starts = findMarkdownTableStartLines(lines);
  if (starts.length <= maxTables) return [text];

  const chunks: string[] = [];
  let offset = 0;
  let tableIndex = maxTables;
  while (tableIndex < starts.length) {
    const cutLine = adjustTableCutLine(lines, starts[tableIndex]!, offset + 1);
    const head = lines.slice(offset, cutLine).join("\n").trimEnd();
    if (head) chunks.push(head);
    offset = cutLine;
    tableIndex += maxTables;
  }
  const tail = lines.slice(offset).join("\n").trimStart();
  if (tail) chunks.push(tail);
  return chunks.length > 0 ? chunks : [text];
}

function cardJsonBytes(card: object): number {
  return Buffer.byteLength(JSON.stringify(card), "utf8");
}

function truncateMarkdown(text: string, maxBytes = MAX_CARD_MARKDOWN_BYTES): string {
  let working = text;
  let truncated = false;

  const lines = working.split("\n");
  const tableStarts = findMarkdownTableStartLines(lines);
  if (tableStarts.length > MAX_CARD_MARKDOWN_TABLES) {
    const cutLine = adjustTableCutLine(lines, tableStarts[MAX_CARD_MARKDOWN_TABLES]!, 1);
    working = lines.slice(0, cutLine).join("\n").trimEnd();
    truncated = true;
  }

  const notice = "\n\n> 正在生成较长内容，最终结果将分卡发送。";
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  if (Buffer.byteLength(working, "utf8") > maxBytes) {
    const clipped = sliceToUtf8Bytes(working, Math.max(128, maxBytes - noticeBytes - 32));
    const open = findOpenFence(clipped);
    working = open ? `${clipped}\n${open.marker}` : clipped;
    truncated = true;
  }

  return truncated ? `${working}${notice}` : working;
}

function escapeInline(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function splitText(text: string, byteLimit: number): string[] {
  if (Buffer.byteLength(text, "utf8") <= byteLimit) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (Buffer.byteLength(remaining, "utf8") > byteLimit) {
    const reserve = 64;
    const effectiveLimit = Math.max(128, byteLimit - reserve);
    const candidate = sliceToUtf8Bytes(remaining, effectiveLimit);
    const paragraph = candidate.lastIndexOf("\n\n");
    const line = candidate.lastIndexOf("\n");
    const boundary = paragraph >= Math.floor(candidate.length * 0.5)
      ? paragraph
      : line >= Math.floor(candidate.length * 0.7)
        ? line
        : candidate.length;
    const safeBoundary = Math.max(1, boundary);
    const rawChunk = remaining.slice(0, safeBoundary).trimEnd();
    const open = findOpenFence(rawChunk);
    parts.push(open ? `${rawChunk}\n${open.marker}` : rawChunk);
    const rawTail = remaining.slice(safeBoundary);
    // 在代码围栏内延续时保留行首缩进，仅移除分隔换行
    const tail = open ? rawTail.replace(/^\r?\n+/, "") : rawTail.trimStart();
    remaining = open && tail ? `${open.marker}${open.lang}\n${tail}` : tail;
  }
  if (remaining) parts.push(remaining);
  return parts;
}

/** 判断消息是否为适合提供「导出为 Markdown 文件」纯图标的正式 AI 对话终稿回复。 */
export function shouldOfferExportReplyButton(message: OutgoingMessage): boolean {
  if (
    message.title !== "AI 助手" ||
    message.status?.state !== "success" ||
    !message.status.fields?.length ||
    Boolean(message.interaction) ||
    message.text.trim().length === 0
  ) {
    return false;
  }
  return Buffer.byteLength(message.text, "utf8") <= MAX_EXPORT_REPLY_ITEM_BYTES;
}

/** 根据回复首行 Markdown 标题或当前时间生成安全的 `.md` 文件名。 */
export function deriveMarkdownExportFileName(markdown: string, now = new Date()): string {
  const lines = markdown.split(/\r?\n/);
  let openFence: OpenFence | undefined;
  let heading: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2]!.trim();
      if (!openFence) {
        openFence = { marker, lang: rest };
      } else if (marker[0] === openFence.marker[0] && marker.length >= openFence.marker.length && rest === "") {
        openFence = undefined;
      }
      continue;
    }
    if (openFence) continue;
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (match?.[1]) {
      heading = match[1];
      break;
    }
  }

  if (heading) {
    const cleaned = heading
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "");
    const safeStem = Array.from(cleaned).slice(0, 48).join("").replace(/[.-]+$/g, "");
    if (safeStem) return `${safeStem}.md`;
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `reply-${stamp}.md`;
}

function buildFooterIconControl(options: {
  elementId: string;
  iconToken: string;
  hoverTip: string;
  callbackValue: Record<string, unknown>;
}): object {
  return {
    tag: "interactive_container",
    element_id: options.elementId,
    width: "auto",
    height: "auto",
    padding: "4px 6px 4px 6px",
    corner_radius: "6px",
    has_border: false,
    background_style: "default",
    hover_tips: { tag: "plain_text", content: options.hoverTip },
    behaviors: [{ type: "callback", value: options.callbackValue }],
    elements: [
      {
        tag: "div",
        width: "auto",
        icon: {
          tag: "standard_icon",
          token: options.iconToken,
          color: "grey",
        },
      },
    ],
  };
}

function splitChunkToJsonBudget(
  chunk: string,
  template: OutgoingMessage,
  elapsedMs: number | undefined,
  cardOptions?: BuildFeishuCardOptions,
): string[] {
  const measure = (text: string): number =>
    cardJsonBytes(assembleFeishuCard({ ...template, text }, text, elapsedMs, cardOptions));

  if (measure(chunk) <= MAX_CARD_JSON_BYTES) return [chunk];

  const overheadBytes = cardJsonBytes(assembleFeishuCard({ ...template, text: "" }, "", elapsedMs, cardOptions));
  const jsonTextBudget = Math.max(512, MAX_CARD_JSON_BYTES - overheadBytes - 256);
  const queue = [chunk];
  const result: string[] = [];

  while (queue.length > 0) {
    const item = queue.shift()!;
    const itemJsonBytes = measure(item);
    if (itemJsonBytes <= MAX_CARD_JSON_BYTES) {
      result.push(item);
      continue;
    }
    const rawBytes = Buffer.byteLength(item, "utf8");
    if (rawBytes <= 512) {
      result.push(item);
      continue;
    }
    const itemJsonTextBytes = Math.max(1, itemJsonBytes - overheadBytes);
    const scaledLimit = Math.floor(rawBytes * (jsonTextBudget / itemJsonTextBytes) * 0.9);
    const nextLimit = Math.max(512, Math.min(rawBytes - 256, scaledLimit));
    if (nextLimit >= rawBytes) {
      result.push(item);
      continue;
    }
    const subChunks = splitText(item, nextLimit);
    if (subChunks.length < 2) {
      result.push(item);
      continue;
    }
    queue.unshift(...subChunks);
  }
  return result;
}

/** 最终回复分卡；保证单卡 JSON <= 28 KB 且表格 <= 4 个，确认控件与运行状态只保留在最后一张。 */
export function splitOutgoingMessage(message: OutgoingMessage, elapsedMs?: number): OutgoingMessage[] {
  const titleReserve = message.title && message.title !== "AI 助手"
    ? Math.min(Buffer.byteLength(message.title, "utf8") + 16, 512)
    : 0;
  const offerExport = shouldOfferExportReplyButton(message);
  const initialChunks = splitByTableLimit(message.text).flatMap((chunk) =>
    splitText(chunk, MAX_CARD_MARKDOWN_BYTES - titleReserve),
  );

  const boundedChunks: string[] = [];
  for (let i = 0; i < initialChunks.length; i++) {
    const isFirst = i === 0;
    const isLast = i === initialChunks.length - 1;
    const template: OutgoingMessage = {
      ...message,
      title: isFirst ? message.title : undefined,
      fallbackText: undefined,
      interaction: isLast ? message.interaction : undefined,
      status: isLast ? message.status : undefined,
    };
    const partElapsed = isLast && template.status ? elapsedMs : undefined;
    const partCardOptions = isLast && offerExport ? { showExportReplyButton: true } : undefined;
    boundedChunks.push(...splitChunkToJsonBudget(initialChunks[i]!, template, partElapsed, partCardOptions));
  }

  if (boundedChunks.length === 1) return [message];
  return boundedChunks.map((text, index) => ({
    ...message,
    title: index === 0 ? message.title : undefined,
    text,
    fallbackText: undefined,
    interaction: index === boundedChunks.length - 1 ? message.interaction : undefined,
    status: index === boundedChunks.length - 1 ? message.status : undefined,
  }));
}

const HIDDEN_CARD_TITLES = new Set([
  "AI 助手",
  "Shell",
  "Shell（不进入模型上下文）",
  "管理命令",
]);

function buildTitleElement(message: OutgoingMessage): object | undefined {
  const title = message.title?.trim();
  if (!title || HIDDEN_CARD_TITLES.has(title)) return undefined;
  const isError = message.status?.state === "error" || /失败|错误|无权限|已禁用/.test(title);
  return {
    tag: "div",
    text: {
      tag: "plain_text",
      content: title,
      text_size: isError ? "heading-4" : "notation",
      text_color: isError ? "red" : "grey",
    },
  };
}

/** 将协议层的结构化状态字段精简为飞书底部单行紧凑展示（保留用量、省去冗余标签与 provider/ 前缀）。 */
function formatCompactStatusField(field: { label: string; value: string }): string | undefined {
  const value = field.value.trim();
  if (!value) return undefined;
  if (field.label === "模型") {
    const slash = value.indexOf("/");
    const modelId = slash >= 0 ? value.slice(slash + 1).trim() : value;
    return modelId && modelId !== "unknown" ? modelId : undefined;
  }
  if (field.label === "上下文") {
    if (value === "暂不可用" || value === "未知" || value === "—") return undefined;
    const compact = value.replace(/\s*[（(][^）)]*%[）)]$/u, "").trim();
    return compact || undefined;
  }
  return `${field.label} ${value}`;
}

/** 状态压缩为一行小号灰色备注，不与正文争夺视觉焦点 */
function buildStatusLine(message: OutgoingMessage, elapsedMs?: number): string {
  const status = message.status;
  // 只有模型调用、占位或异常等明确携带 status 的结果才展示运行备注。
  // 纯命令和本地逻辑不因适配器传入 elapsedMs 而自动产生状态行。
  if (!status) return "";

  const parts: string[] = [];
  if (
    status.state === "processing" ||
    status.state === "error" ||
    status.state === "info"
  ) {
    parts.push(
      status.label ||
        (status.state === "processing" ? "生成中" : status.state === "error" ? "失败" : "提示"),
    );
  }
  for (const field of status.fields ?? []) {
    const formatted = formatCompactStatusField(field);
    if (formatted) parts.push(formatted);
  }
  if (status.detail) parts.push(status.detail);
  if (elapsedMs !== undefined) parts.push(`${(elapsedMs / 1000).toFixed(1)}s`);

  return parts.join(" · ");
}

function buildDisabledTips(reason?: string, fallbackTip?: string): object {
  return {
    tag: "plain_text",
    content: (reason || fallbackTip || DEFAULT_DISABLED_TIP).slice(0, 100),
  };
}

function revisionFields(revision?: number): { _v?: number } {
  return revision !== undefined && revision > 0 ? { _v: revision } : {};
}

function buildActionButton(
  btn: ActionButton,
  elementId: string,
  options?: {
    compact?: boolean;
    forceDisabled?: boolean;
    disabledTip?: string;
    revision?: number;
  },
): object {
  const isDisabled = Boolean(options?.forceDisabled || btn.disabled);
  const type = options?.compact
    ? (btn.style === "primary" ? "primary" : btn.style === "danger" ? "danger" : "default")
    : (btn.style === "primary" ? "primary_filled" : btn.style === "danger" ? "danger_filled" : "default");
  return {
    tag: "button",
    element_id: elementId,
    text: { tag: "plain_text", content: btn.label.slice(0, 60) },
    type,
    ...(options?.compact ? { size: "small", width: "default" } : { width: "fill" }),
    ...(isDisabled
      ? {
          disabled: true,
          disabled_tips: buildDisabledTips(btn.disabledReason, options?.disabledTip),
        }
      : {
          ...(btn.confirm
            ? {
                confirm: {
                  title: { tag: "plain_text", content: btn.confirm.title.slice(0, 100) },
                  text: { tag: "plain_text", content: btn.confirm.text.slice(0, 300) },
                },
              }
            : {}),
          behaviors: [{
            type: "callback",
            value: { ...revisionFields(options?.revision), action: btn.action, value: btn.value },
          }],
        }),
  };
}

function renderActionButtonRows(
  buttons: ActionButton[],
  idPrefix: string,
  options?: BuildFeishuCardOptions,
  forceDisabled?: boolean,
): object[] {
  const limited = buttons.slice(0, 12);
  const rows: object[] = [];
  for (let i = 0; i < limited.length; i += 2) {
    const row = limited.slice(i, i + 2);
    rows.push({
      tag: "column_set",
      horizontal_spacing: "8px",
      columns: row.map((btn, colIdx) => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [
          buildActionButton(btn, `${idPrefix}_${i + colIdx}`, {
            forceDisabled: Boolean(forceDisabled || options?.disabled),
            disabledTip: options?.disabledTip,
            revision: options?.revision,
          }),
        ],
      })),
    });
  }
  return rows;
}

function renderTogglesInteraction(
  interaction: TogglesInteraction,
  options?: BuildFeishuCardOptions,
): object[] {
  return interaction.items.slice(0, 20).map((item, idx) => {
    const isDisabled = Boolean(options?.disabled || item.disabled);
    const id = `di_chk_${idx}`;
    return {
      tag: "checker",
      element_id: id,
      name: id,
      checked: item.checked,
      text: { tag: "plain_text", content: item.label.slice(0, 100) },
      checked_style: { show_strikethrough: false, opacity: 1 },
      ...(isDisabled
        ? {
            disabled: true,
            disabled_tips: buildDisabledTips(item.disabledReason, options?.disabledTip),
          }
        : {
            behaviors: [{
              type: "callback",
              value: {
                ...revisionFields(options?.revision),
                next: item.checked ? item.uncheckedValue : item.checkedValue,
                action: item.action,
                on: item.checkedValue,
                off: item.uncheckedValue,
              },
            }],
          }),
    };
  });
}

function renderItemListInteraction(
  interaction: ItemListInteraction,
  options?: BuildFeishuCardOptions,
): object[] {
  const elements: object[] = [];
  const entries = interaction.items.slice(0, 25);
  for (let rowIdx = 0; rowIdx < entries.length; rowIdx++) {
    const entry = entries[rowIdx]!;
    const leftElements: object[] = [
      {
        tag: "div",
        text: {
          tag: "plain_text",
          content: entry.title.slice(0, 100),
          text_size: "normal",
        },
      },
    ];
    if (entry.subtitle) {
      leftElements.push({
        tag: "div",
        text: {
          tag: "plain_text",
          content: entry.subtitle.slice(0, 120),
          text_size: "notation",
          text_color: "grey",
        },
      });
    }
    const columns: object[] = [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: leftElements,
      },
    ];
    if (entry.badge) {
      columns.push({
        tag: "column",
        width: "auto",
        horizontal_align: "right",
        vertical_align: "center",
        elements: [
          {
            tag: "div",
            text: {
              tag: "plain_text",
              content: entry.badge.slice(0, 24),
              text_size: "notation",
              text_color: "grey",
            },
          },
        ],
      });
    }
    for (let btnIdx = 0; btnIdx < Math.min(entry.actions?.length ?? 0, 3); btnIdx++) {
      const btn = entry.actions![btnIdx]!;
      columns.push({
        tag: "column",
        width: "auto",
        horizontal_align: "right",
        vertical_align: "center",
        elements: [
          buildActionButton(btn, `di_r${rowIdx}_b${btnIdx}`, {
            compact: true,
            forceDisabled: options?.disabled,
            disabledTip: options?.disabledTip,
            revision: options?.revision,
          }),
        ],
      });
    }
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns,
    });
  }

  if (interaction.addPicker) {
    const addOptions = interaction.addPicker.options.slice(0, 100);
    if (addOptions.length > 0) {
      if (entries.length > 0) elements.push({ tag: "hr" });
      const pickerDisabled = Boolean(options?.disabled || interaction.addPicker.disabled);
      const addOptionValues = new Set(addOptions.map((option) => option.value));
      const initialOption =
        interaction.addPicker.selectedValue && addOptionValues.has(interaction.addPicker.selectedValue)
          ? interaction.addPicker.selectedValue
          : undefined;
      elements.push({
        tag: "select_static",
        element_id: "di_add_picker",
        name: interaction.addPicker.action,
        width: "fill",
        placeholder: { tag: "plain_text", content: interaction.addPicker.placeholder.slice(0, 100) },
        ...(initialOption ? { initial_option: initialOption } : {}),
        options: addOptions.map((option) => ({
          text: { tag: "plain_text", content: option.label.slice(0, 100) },
          value: option.value,
        })),
        ...(pickerDisabled
          ? { disabled: true }
          : { behaviors: [{ type: "callback", value: { ...revisionFields(options?.revision), action: interaction.addPicker.action } }] }),
      });
    }
  }

  return elements;
}

function renderMultiPickerInteraction(
  interaction: MultiPickerInteraction,
  options?: BuildFeishuCardOptions,
): object[] {
  const slicedOptions = interaction.options.slice(0, 100);
  if (slicedOptions.length === 0) return [];
  const optionValues = new Set(slicedOptions.map((option) => option.value));
  const validSelected = interaction.selectedValues.filter((value) => optionValues.has(value));
  const isDisabled = Boolean(options?.disabled || interaction.disabled);
  const elements: object[] = [
    {
      tag: "form",
      name: "di_multi_form",
      direction: "vertical",
      vertical_spacing: "8px",
      elements: [
        {
          tag: "multi_select_static",
          element_id: "di_ms_pick",
          name: "di_multi_values",
          width: "fill",
          required: true,
          placeholder: { tag: "plain_text", content: interaction.placeholder.slice(0, 100) },
          selected_values: validSelected,
          options: slicedOptions.map((option) => ({
            text: { tag: "plain_text", content: option.label.slice(0, 100) },
            value: option.value,
          })),
          ...(isDisabled ? { disabled: true } : {}),
        },
        {
          tag: "button",
          element_id: "di_ms_submit",
          name: options?.revision && options.revision > 0 ? `di_multi_submit_${options.revision}` : "di_multi_submit",
          text: { tag: "plain_text", content: interaction.submitLabel.slice(0, 60) },
          type: "primary_filled",
          width: "fill",
          form_action_type: "submit",
          ...(isDisabled
            ? {
                disabled: true,
                disabled_tips: buildDisabledTips(interaction.disabledReason, options?.disabledTip),
              }
            : {}),
        },
      ],
    },
  ];
  if (interaction.actions && interaction.actions.length > 0) {
    elements.push(...renderActionButtonRows(interaction.actions, "di_ms_act", options, isDisabled));
  }
  return elements;
}

function buildCardSummary(message: OutgoingMessage): string {
  const source = message.text
    .replace(/^`{3,}[^\n]*\n?/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const titlePrefix = message.title && message.title !== "AI 助手" ? `${message.title}` : "";
  if (!source) return (titlePrefix || "交互卡片").slice(0, 100);
  return `${titlePrefix ? `${titlePrefix}：` : ""}${source}`.slice(0, 100);
}

function assembleFeishuCard(
  message: OutgoingMessage,
  markdownContent: string,
  elapsedMs?: number,
  options?: BuildFeishuCardOptions,
): object {
  const elements: object[] = [];
  const titleElement = buildTitleElement(message);
  if (titleElement) elements.push(titleElement);
  if (markdownContent.trim().length > 0) {
    elements.push({
      tag: "markdown",
      content: markdownContent,
      text_size: "normal",
    });
  }

  const inlineStopButton =
    message.status?.state === "processing" &&
    message.interaction?.type === "actions" &&
    message.interaction.buttons.length === 1 &&
    message.interaction.buttons[0]!.action === "chat.abort"
      ? message.interaction.buttons[0]!
      : undefined;

  if (message.interaction?.type === "picker") {
    const pickerDisabled = Boolean(options?.disabled || message.interaction.disabled);
    const slicedOptions = message.interaction.options.slice(0, 100);
    if (slicedOptions.length > 0) {
      const optionValues = new Set(slicedOptions.map((option) => option.value));
      const initialOption =
        message.interaction.selectedValue && optionValues.has(message.interaction.selectedValue)
          ? message.interaction.selectedValue
          : undefined;
      elements.push({
        tag: "select_static",
        element_id: "di_picker",
        name: message.interaction.action,
        width: "fill",
        placeholder: { tag: "plain_text", content: message.interaction.placeholder.slice(0, 100) },
        ...(initialOption ? { initial_option: initialOption } : {}),
        options: slicedOptions.map((option) => ({
          text: { tag: "plain_text", content: option.label.slice(0, 100) },
          value: option.value,
        })),
        ...(pickerDisabled
          ? { disabled: true }
          : { behaviors: [{ type: "callback", value: { ...revisionFields(options?.revision), action: message.interaction.action } }] }),
      });
    }
    const pickerActions = message.interaction.actions;
    if (pickerActions && pickerActions.length === 1 && (pickerActions[0]!.style ?? "default") === "default") {
      // 单一轻量后续动作（如「设为默认」）渲染为左对齐紧凑小号描边按钮，不拉成整宽长条
      elements.push(
        buildActionButton(pickerActions[0]!, "di_picker_act_0", {
          compact: true,
          forceDisabled: Boolean(pickerDisabled || options?.disabled),
          disabledTip: options?.disabledTip,
          revision: options?.revision,
        }),
      );
    } else if (pickerActions && pickerActions.length > 0) {
      elements.push(...renderActionButtonRows(pickerActions, "di_picker_act", options, pickerDisabled));
    }
  }

  if (message.interaction?.type === "multi_picker") {
    elements.push(...renderMultiPickerInteraction(message.interaction, options));
  }

  if (message.interaction?.type === "toggles") {
    elements.push(...renderTogglesInteraction(message.interaction, options));
  }

  if (message.interaction?.type === "item_list") {
    elements.push(...renderItemListInteraction(message.interaction, options));
  }

  if (message.interaction?.type === "confirmation") {
    const confirmDisabled = Boolean(options?.disabled || message.interaction.disabled);
    elements.push({
      tag: "column_set",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [{
            tag: "button",
            element_id: "di_confirm",
            text: { tag: "plain_text", content: message.interaction.confirmLabel.slice(0, 60) },
            type: "primary_filled",
            width: "fill",
            ...(confirmDisabled
              ? {
                  disabled: true,
                  disabled_tips: buildDisabledTips(message.interaction.disabledReason, options?.disabledTip),
                }
              : {
                  confirm: {
                    title: { tag: "plain_text", content: (message.interaction.confirmTitle ?? message.interaction.confirmLabel).slice(0, 100) },
                    text: { tag: "plain_text", content: (message.interaction.confirmText ?? "确认执行此操作？").slice(0, 300) },
                  },
                  behaviors: [{
                    type: "callback",
                    value: {
                      ...revisionFields(options?.revision),
                      action: message.interaction.confirmAction,
                      token: message.interaction.token,
                    },
                  }],
                }),
          }],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [{
            tag: "button",
            element_id: "di_cancel",
            text: { tag: "plain_text", content: message.interaction.cancelLabel.slice(0, 60) },
            type: "default",
            width: "fill",
            ...(confirmDisabled
              ? {
                  disabled: true,
                  disabled_tips: buildDisabledTips(message.interaction.disabledReason, options?.disabledTip),
                }
              : {
                  behaviors: [{
                    type: "callback",
                    value: {
                      ...revisionFields(options?.revision),
                      action: message.interaction.cancelAction,
                      token: message.interaction.token,
                    },
                  }],
                }),
          }],
        },
      ],
    });
  }

  if (message.interaction?.type === "actions" && !inlineStopButton && message.interaction.buttons.length > 0) {
    elements.push(...renderActionButtonRows(message.interaction.buttons, "di_act", options));
  }

  const statusLine = buildStatusLine(message, elapsedMs);
  const footerIconControl = inlineStopButton
    ? buildFooterIconControl({
        elementId: "di_stop",
        iconToken: "stop_outlined",
        hoverTip: "停止生成",
        callbackValue: { action: inlineStopButton.action, value: inlineStopButton.value },
      })
    : options?.showExportReplyButton &&
        !options?.disabled &&
        message.status?.state === "success" &&
        markdownContent.trim().length > 0
      ? buildFooterIconControl({
          elementId: "di_export_md",
          iconToken: "cloud-download_outlined",
          hoverTip: "导出 Markdown 文件",
          callbackValue: {
            ...revisionFields(options?.revision),
            action: FEISHU_EXPORT_REPLY_ACTION,
            value: "markdown",
          },
        })
      : undefined;

  if (statusLine || footerIconControl) {
    const statusColor = message.status?.state === "error" ? "red" : "grey";
    if (elements.length > 0) elements.push({ tag: "hr" });
    if (footerIconControl) {
      elements.push({
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "8px",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            vertical_align: "center",
            elements: [
              {
                tag: "div",
                text: {
                  tag: "plain_text",
                  content: statusLine || (inlineStopButton ? "处理中" : "已完成"),
                  text_size: "notation",
                  text_color: statusColor,
                  lines: 1,
                },
              },
            ],
          },
          {
            tag: "column",
            width: "auto",
            horizontal_align: "right",
            vertical_align: "center",
            elements: [footerIconControl],
          },
        ],
      });
    } else {
      elements.push({
        tag: "div",
        text: {
          tag: "plain_text",
          content: statusLine,
          text_size: "notation",
          text_color: statusColor,
          lines: 1,
        },
      });
    }
  }

  if (elements.length === 0) {
    elements.push({
      tag: "div",
      text: {
        tag: "plain_text",
        content: "（无内容）",
        text_size: "notation",
        text_color: "grey",
      },
    });
  }

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: buildCardSummary(message) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      vertical_spacing: "8px",
      elements,
    },
  };
}

/**
 * 极简飞书 Card 2.0：正文 + 原生结构化控件 + 一行状态备注。
 * 支持 options.disabled 原位置灰锁定所有交互控件，不删控件、不跳版面；
 * 并保证最终序列化 JSON 不超过飞书单卡安全字节预算。
 */
export function buildFeishuCard(
  message: OutgoingMessage,
  elapsedMs?: number,
  options?: BuildFeishuCardOptions,
): object {
  let content = message.text.trim().length > 0 ? truncateMarkdown(message.text, MAX_CARD_MARKDOWN_BYTES) : "";
  let card = assembleFeishuCard(message, content, elapsedMs, options);
  if (content.length === 0) return card;

  let limit = Math.min(MAX_CARD_MARKDOWN_BYTES, Buffer.byteLength(content, "utf8"));
  const overheadBytes = cardJsonBytes(assembleFeishuCard(message, "", elapsedMs, options));
  const jsonTextBudget = Math.max(256, MAX_CARD_JSON_BYTES - overheadBytes - 128);

  for (let pass = 0; pass < 8; pass++) {
    const bytes = cardJsonBytes(card);
    if (bytes <= MAX_CARD_JSON_BYTES) return card;
    const rawBytes = Buffer.byteLength(content, "utf8");
    const jsonTextBytes = Math.max(1, bytes - overheadBytes);
    const scaled = Math.floor(rawBytes * (jsonTextBudget / jsonTextBytes) * 0.9);
    const excess = bytes - MAX_CARD_JSON_BYTES;
    const candidate = Math.min(limit - 256, Math.min(rawBytes - 256, Math.min(scaled, rawBytes - Math.ceil(excess * 1.1))));
    const nextLimit = Math.max(256, candidate);
    if (nextLimit >= limit && rawBytes <= 256) break;
    limit = nextLimit;
    content = truncateMarkdown(message.text, limit);
    card = assembleFeishuCard(message, content, elapsedMs, options);
  }
  return card;
}

/** 私聊秘密输入卡片；初始卡片不包含秘密，提交值只存在于飞书 form_value 回调。 */
export function buildSecretInputCard(request: SecretInputRequest, options?: BuildAuthCardOptions): object {
  const isDisabled = Boolean(options?.disabled);
  const titleText = options?.statusNote ? `${request.title} · ${options.statusNote}` : request.title;
  const submitButtonName = options?.revision ? `di_secret_submit_${options.revision}` : "di_secret_submit";
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: titleText.slice(0, 100) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      vertical_spacing: "8px",
      elements: [
        {
          tag: "div",
          text: {
            tag: "plain_text",
            content: titleText,
            text_size: "notation",
            text_color: "grey",
          },
        },
        {
          tag: "markdown",
          content: `${escapeInline(request.message)}\n\n> 输入内容仅用于本次认证，不会进入聊天消息或 Agent 上下文。`,
          text_size: "normal",
        },
        ...(options?.validationHint
          ? [
              {
                tag: "div",
                text: {
                  tag: "plain_text",
                  content: options.validationHint,
                  text_size: "notation",
                  text_color: "red",
                },
              },
            ]
          : []),
        {
          tag: "form",
          name: "di_secret_form",
          direction: "vertical",
          vertical_spacing: "8px",
          elements: [
            {
              tag: "input",
              name: "secret",
              input_type: "password",
              required: true,
              width: "fill",
              max_length: Math.min(Math.max(request.maxLength ?? 1000, 1), 1000),
              placeholder: {
                tag: "plain_text",
                content: (request.placeholder || "请输入认证信息").slice(0, 100),
              },
              ...(isDisabled
                ? {
                    disabled: true,
                    disabled_tips: buildDisabledTips(options?.statusNote || "本次认证已结束"),
                  }
                : {}),
            },
            {
              tag: "button",
              name: submitButtonName,
              text: { tag: "plain_text", content: options?.submitLabel || "保存并登录" },
              type: "primary_filled",
              width: "fill",
              form_action_type: "submit",
              ...(isDisabled
                ? {
                    disabled: true,
                    disabled_tips: buildDisabledTips(options?.statusNote || "本次认证已结束"),
                  }
                : {}),
            },
          ],
        },
        {
          tag: "button",
          element_id: "di_secret_cancel",
          text: { tag: "plain_text", content: options?.cancelLabel || "取消" },
          type: "default",
          width: "fill",
          ...(isDisabled
            ? {
                disabled: true,
                disabled_tips: buildDisabledTips(options?.statusNote || "本次认证已结束"),
              }
            : {
                behaviors: [{ type: "callback", value: { action: "auth.secret.cancel" } }],
              }),
        },
      ],
    },
  };
}

/** OAuth 等认证流程的请求级选择、文本或 manual code 输入。 */
export function buildRequestInputCard(request: RequestInputRequest, options?: BuildAuthCardOptions): object {
  const isDisabled = Boolean(options?.disabled);
  const titleText = options?.statusNote ? `${request.title} · ${options.statusNote}` : request.title;
  const submitButtonName = options?.revision ? `di_auth_input_submit_${options.revision}` : "di_auth_input_submit";
  const selectOptions = (request.options ?? []).slice(0, 100);
  const inputElement = request.type === "select"
    ? (selectOptions.length > 0
        ? {
            tag: "select_static",
            element_id: "di_auth_select",
            name: options?.revision ? `auth_input_${options.revision}` : "auth_input",
            width: "fill",
            placeholder: { tag: "plain_text", content: (request.placeholder || "请选择").slice(0, 100) },
            options: selectOptions.map((option) => ({
              text: { tag: "plain_text", content: option.label.slice(0, 100) },
              value: option.value,
            })),
            ...(isDisabled
              ? { disabled: true }
              : { behaviors: [{ type: "callback", value: { action: "auth.input.submit" } }] }),
          }
        : {
            tag: "div",
            text: { tag: "plain_text", content: "当前没有可选项，请点击下方取消。", text_size: "notation", text_color: "grey" },
          })
    : {
        tag: "form",
        name: "di_auth_input_form",
        direction: "vertical",
        vertical_spacing: "8px",
        elements: [
          {
            tag: "input",
            name: "auth_input",
            input_type: "text",
            required: true,
            width: "fill",
            max_length: Math.min(Math.max(request.maxLength ?? 1000, 1), 1000),
            placeholder: {
              tag: "plain_text",
              content: (request.placeholder || (request.type === "manual_code" ? "请输入授权码" : "请输入内容")).slice(0, 100),
            },
            ...(isDisabled
              ? {
                  disabled: true,
                  disabled_tips: buildDisabledTips(options?.statusNote || "本次认证已结束"),
                }
              : {}),
          },
          {
            tag: "button",
            name: submitButtonName,
            text: { tag: "plain_text", content: options?.submitLabel || "提交" },
            type: "primary_filled",
            width: "fill",
            form_action_type: "submit",
            ...(isDisabled
              ? {
                  disabled: true,
                  disabled_tips: buildDisabledTips(options?.statusNote || "本次认证已结束"),
                }
              : {}),
          },
        ],
      };

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: titleText.slice(0, 100) },
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 12px 12px",
      vertical_spacing: "8px",
      elements: [
        {
          tag: "div",
          text: {
            tag: "plain_text",
            content: titleText,
            text_size: "notation",
            text_color: "grey",
          },
        },
        ...(options?.validationHint
          ? [
              {
                tag: "div",
                text: {
                  tag: "plain_text",
                  content: options.validationHint,
                  text_size: "notation",
                  text_color: "red",
                },
              },
            ]
          : []),
        {
          tag: "markdown",
          content: `${escapeInline(request.message)}\n\n> 此输入只用于当前认证流程，不会作为聊天消息发送。`,
          text_size: "normal",
        },
        inputElement,
        {
          tag: "button",
          element_id: "di_auth_input_cancel",
          text: { tag: "plain_text", content: options?.cancelLabel || "取消" },
          type: "default",
          width: "fill",
          ...(isDisabled
            ? {
                disabled: true,
                disabled_tips: buildDisabledTips(options?.statusNote || "本次认证已结束"),
              }
            : {
                behaviors: [{ type: "callback", value: { action: "auth.input.cancel" } }],
              }),
        },
      ],
    },
  };
}

export interface PendingCardHint {
  text: string;
  label: string;
  abortable?: boolean;
  stopLabel?: string;
}

/** 收到消息后立即回复的轻量占位卡片，随后由流式或最终结果原地替换 */
export function buildPendingCard(hint?: PendingCardHint): object {
  const text = hint?.text ?? "正在思考…";
  const label = hint?.label ?? "处理中";
  const abortable = hint?.abortable ?? true;
  return buildFeishuCard({
    text,
    status: { state: "processing", label },
    ...(abortable
      ? {
          interaction: {
            type: "actions",
            buttons: [
              {
                label: hint?.stopLabel ?? "停止",
                action: "chat.abort",
                value: "abort",
                style: "default",
              },
            ],
          },
        }
      : {}),
  });
}
