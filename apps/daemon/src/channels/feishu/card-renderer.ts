import type { MessageStatusState, OutgoingMessage } from "@di/core";

const MAX_MARKDOWN_CHARS = 28_000;

const STATE_STYLE: Record<
  MessageStatusState,
  { template: "blue" | "green" | "red"; color: "blue" | "green" | "red"; icon: string }
> = {
  processing: { template: "blue", color: "blue", icon: "loading_outlined" },
  success: { template: "green", color: "green", icon: "yes_outlined" },
  error: { template: "red", color: "red", icon: "warning_outlined" },
  info: { template: "blue", color: "blue", icon: "info_outlined" },
};

function truncateMarkdown(text: string): string {
  if (text.length <= MAX_MARKDOWN_CHARS) return text;
  return `${text.slice(0, MAX_MARKDOWN_CHARS)}\n\n> 内容过长，已截断显示。`;
}

function escapeInline(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * 将核心结构化消息渲染为飞书 Card 2.0。
 * 卡片固定包含主内容区和状态区，picker 映射为 select_static。
 */
export function buildFeishuCard(message: OutgoingMessage, elapsedMs?: number): object {
  const status = message.status ?? { state: "info" as const, label: "已响应" };
  const style = STATE_STYLE[status.state];
  const statusFields = [
    ...(status.fields ?? []),
    ...(elapsedMs === undefined
      ? []
      : [{ label: "耗时", value: `${(elapsedMs / 1000).toFixed(1)} 秒` }]),
  ];

  const elements: object[] = [
    {
      tag: "column_set",
      flex_mode: "none",
      margin: "0px 0px 12px 0px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          background_style: "grey-50",
          padding: "12px",
          vertical_spacing: "4px",
          elements: [
            {
              tag: "markdown",
              content: truncateMarkdown(message.text),
              text_size: "normal",
            },
          ],
        },
      ],
    },
  ];

  if (message.interaction?.type === "picker") {
    elements.push({
      tag: "select_static",
      element_id: "model_picker",
      name: message.interaction.action,
      width: "fill",
      placeholder: { tag: "plain_text", content: message.interaction.placeholder },
      initial_option: message.interaction.selectedValue,
      options: message.interaction.options.slice(0, 100).map((option) => ({
        text: { tag: "plain_text", content: option.label.slice(0, 100) },
        value: option.value,
      })),
      behaviors: [{ type: "callback", value: { action: message.interaction.action } }],
      margin: "0px 0px 12px 0px",
    });
  }

  elements.push({
    tag: "column_set",
    flex_mode: "none",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        background_style: `${style.color}-50`,
        padding: "10px 12px",
        vertical_spacing: "4px",
        elements: [
          {
            tag: "markdown",
            content: `**状态**  <text_tag color='${style.color}'>${escapeInline(status.label)}</text_tag>`,
          },
          ...(status.detail
            ? [
                {
                  tag: "markdown",
                  content: `<font color='grey'>${escapeInline(status.detail)}</font>`,
                  text_size: "notation",
                },
              ]
            : []),
          ...(statusFields.length > 0
            ? [
                {
                  tag: "div",
                  fields: statusFields.map((field) => ({
                    is_short: true,
                    text: {
                      tag: "lark_md",
                      content: `**${escapeInline(field.label)}**\n${escapeInline(field.value)}`,
                    },
                  })),
                },
              ]
            : []),
        ],
      },
    ],
  });

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: `${message.title ?? "AI 助手"}：${status.label}` },
    },
    header: {
      title: { tag: "plain_text", content: message.title ?? "AI 助手" },
      subtitle: { tag: "plain_text", content: "回复你的消息" },
      template: style.template,
      icon: { tag: "standard_icon", token: "myai_colorful" },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: status.label },
          color: style.color,
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px 12px 20px 12px",
      elements,
    },
  };
}

export function buildProcessingCard(): object {
  return buildFeishuCard({
    title: "AI 助手",
    text: "正在处理你的请求，请稍候……",
    status: {
      state: "processing",
      label: "处理中",
      fields: [
        { label: "模型", value: "初始化中" },
        { label: "上下文", value: "读取中" },
        { label: "会话", value: "已进入处理队列" },
      ],
    },
  });
}
