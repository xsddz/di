import type { ActionButton, OutgoingMessage, RequestInputRequest, SecretInputRequest } from "@di/core";

export const MAX_CARD_MARKDOWN_CHARS = 28_000;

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

function truncateMarkdown(text: string): string {
  if (text.length <= MAX_CARD_MARKDOWN_CHARS) return text;
  const clipped = text.slice(0, MAX_CARD_MARKDOWN_CHARS);
  const open = findOpenFence(clipped);
  const closed = open ? `${clipped}\n${open.marker}` : clipped;
  return `${closed}\n\n> 正在生成较长内容，最终结果将分卡发送。`;
}

function escapeInline(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    const reserve = 24;
    const effectiveLimit = Math.max(64, limit - reserve);
    const candidate = remaining.slice(0, effectiveLimit);
    const paragraph = candidate.lastIndexOf("\n\n");
    const line = candidate.lastIndexOf("\n");
    const boundary = paragraph >= Math.floor(effectiveLimit * 0.5)
      ? paragraph
      : line >= Math.floor(effectiveLimit * 0.7)
        ? line
        : effectiveLimit;
    const rawChunk = remaining.slice(0, boundary).trimEnd();
    const open = findOpenFence(rawChunk);
    parts.push(open ? `${rawChunk}\n${open.marker}` : rawChunk);
    const tail = remaining.slice(boundary).trimStart();
    remaining = open && tail ? `${open.marker}${open.lang}\n${tail}` : tail;
  }
  if (remaining) parts.push(remaining);
  return parts;
}

/** 最终回复分卡；确认控件和运行状态只保留在最后一张。 */
export function splitOutgoingMessage(message: OutgoingMessage): OutgoingMessage[] {
  const titleReserve = message.title && message.title !== "AI 助手" ? Math.min(message.title.length + 8, 256) : 0;
  const chunks = splitText(message.text, MAX_CARD_MARKDOWN_CHARS - titleReserve);
  if (chunks.length === 1) return [message];
  return chunks.map((text, index) => ({
    ...message,
    title: index === 0 ? message.title : undefined,
    text,
    fallbackText: undefined,
    interaction: index === chunks.length - 1 ? message.interaction : undefined,
    status: index === chunks.length - 1 ? message.status : undefined,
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

function buildMainContent(message: OutgoingMessage): string {
  return truncateMarkdown(message.text);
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
    parts.push(`${field.label} ${field.value}`);
  }
  if (status.detail) parts.push(status.detail);
  if (elapsedMs !== undefined) parts.push(`${(elapsedMs / 1000).toFixed(1)}s`);

  return parts.join(" · ");
}

function renderActionButtonRows(buttons: ActionButton[], idPrefix: string): object[] {
  const limited = buttons.slice(0, 12);
  const mapButtonType = (style?: ActionButton["style"]) =>
    style === "primary" ? "primary_filled" : style === "danger" ? "danger_filled" : "default";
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
        elements: [{
          tag: "button",
          element_id: `${idPrefix}_${i + colIdx}`,
          text: { tag: "plain_text", content: btn.label.slice(0, 60) },
          type: mapButtonType(btn.style),
          width: "fill",
          behaviors: [{
            type: "callback",
            value: { action: btn.action, value: btn.value },
          }],
        }],
      })),
    });
  }
  return rows;
}

function buildCardSummary(message: OutgoingMessage): string {
  const source = message.text
    .replace(/^`{3,}[^\n]*\n?/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const titlePrefix = message.title && message.title !== "AI 助手" ? `${message.title}：` : "";
  return `${titlePrefix}${source}`.slice(0, 100);
}

/**
 * 极简飞书 Card 2.0：正文 + 可选交互 + 一行灰色状态备注。
 * 不使用 header、彩色状态块或冗余的处理中/已完成文案。
 */
export function buildFeishuCard(message: OutgoingMessage, elapsedMs?: number): object {
  const elements: object[] = [];
  const titleElement = buildTitleElement(message);
  if (titleElement) elements.push(titleElement);
  elements.push({
    tag: "markdown",
    content: buildMainContent(message),
    text_size: "normal",
  });

  if (message.interaction?.type === "picker") {
    elements.push({
      tag: "select_static",
      element_id: "di_picker",
      name: message.interaction.action,
      width: "fill",
      placeholder: { tag: "plain_text", content: message.interaction.placeholder },
      initial_option: message.interaction.selectedValue,
      options: message.interaction.options.slice(0, 100).map((option) => ({
        text: { tag: "plain_text", content: option.label.slice(0, 100) },
        value: option.value,
      })),
      behaviors: [{ type: "callback", value: { action: message.interaction.action } }],
    });
    if (message.interaction.actions && message.interaction.actions.length > 0) {
      elements.push(...renderActionButtonRows(message.interaction.actions, "di_picker_act"));
    }
  }

  if (message.interaction?.type === "confirmation") {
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
            text: { tag: "plain_text", content: message.interaction.confirmLabel },
            type: "primary_filled",
            width: "fill",
            confirm: {
              title: { tag: "plain_text", content: message.interaction.confirmTitle ?? message.interaction.confirmLabel },
              text: { tag: "plain_text", content: message.interaction.confirmText ?? "确认执行此操作？" },
            },
            behaviors: [{
              type: "callback",
              value: { action: message.interaction.confirmAction, token: message.interaction.token },
            }],
          }],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [{
            tag: "button",
            element_id: "di_cancel",
            text: { tag: "plain_text", content: message.interaction.cancelLabel },
            type: "default",
            width: "fill",
            behaviors: [{
              type: "callback",
              value: { action: message.interaction.cancelAction, token: message.interaction.token },
            }],
          }],
        },
      ],
    });
  }

  if (message.interaction?.type === "actions" && message.interaction.buttons.length > 0) {
    elements.push(...renderActionButtonRows(message.interaction.buttons, "di_act"));
  }

  const statusLine = buildStatusLine(message, elapsedMs);
  if (statusLine) {
    elements.push(
      { tag: "hr" },
      {
        tag: "div",
        text: {
          tag: "plain_text",
          content: statusLine,
          text_size: "notation",
          text_color: "grey",
          lines: 1,
        },
      },
    );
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

/** 私聊秘密输入卡片；初始卡片不包含秘密，提交值只存在于飞书 form_value 回调。 */
export function buildSecretInputCard(request: SecretInputRequest): object {
  return {
    schema: "2.0",
    config: {
      update_multi: false,
      width_mode: "default",
      summary: { content: "安全认证输入" },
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
            content: request.title,
            text_size: "notation",
            text_color: "grey",
          },
        },
        {
          tag: "markdown",
          content: `${escapeInline(request.message)}\n\n> 输入内容仅用于本次认证，不会进入聊天消息或 Agent 上下文。`,
          text_size: "normal",
        },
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
            },
            {
              tag: "button",
              name: "di_secret_submit",
              text: { tag: "plain_text", content: "保存并登录" },
              type: "primary_filled",
              width: "fill",
              form_action_type: "submit",
            },
          ],
        },
        {
          tag: "button",
          element_id: "di_secret_cancel",
          text: { tag: "plain_text", content: "取消" },
          type: "default",
          width: "fill",
          behaviors: [{ type: "callback", value: { action: "auth.secret.cancel" } }],
        },
      ],
    },
  };
}

/** OAuth 等认证流程的请求级选择、文本或 manual code 输入。 */
export function buildRequestInputCard(request: RequestInputRequest): object {
  const inputElement = request.type === "select"
    ? {
        tag: "select_static",
        element_id: "di_auth_select",
        name: "auth_input",
        width: "fill",
        placeholder: { tag: "plain_text", content: (request.placeholder || "请选择").slice(0, 100) },
        options: (request.options ?? []).slice(0, 100).map((option) => ({
          text: { tag: "plain_text", content: option.label.slice(0, 100) },
          value: option.value,
        })),
        behaviors: [{ type: "callback", value: { action: "auth.input.submit" } }],
      }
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
            max_length: Math.min(Math.max(request.maxLength ?? 2000, 1), 2000),
            placeholder: {
              tag: "plain_text",
              content: (request.placeholder || (request.type === "manual_code" ? "请输入授权码" : "请输入内容")).slice(0, 100),
            },
          },
          {
            tag: "button",
            name: "di_auth_input_submit",
            text: { tag: "plain_text", content: "提交" },
            type: "primary_filled",
            width: "fill",
            form_action_type: "submit",
          },
        ],
      };

  return {
    schema: "2.0",
    config: {
      update_multi: false,
      width_mode: "default",
      summary: { content: "认证输入" },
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
            content: request.title,
            text_size: "notation",
            text_color: "grey",
          },
        },
        {
          tag: "markdown",
          content: `${escapeInline(request.message)}\n\n> 此输入只用于当前认证流程，不会作为聊天消息发送。`,
          text_size: "normal",
        },
        inputElement,
        {
          tag: "button",
          element_id: "di_auth_input_cancel",
          text: { tag: "plain_text", content: "取消" },
          type: "default",
          width: "fill",
          behaviors: [{ type: "callback", value: { action: "auth.input.cancel" } }],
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
                label: hint?.stopLabel ?? "停止生成",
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
