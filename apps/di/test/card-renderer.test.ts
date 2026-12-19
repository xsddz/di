import assert from "node:assert/strict";
import test from "node:test";
import { buildFeishuCard, buildRequestInputCard, buildSecretInputCard, MAX_CARD_MARKDOWN_CHARS, splitOutgoingMessage } from "../src/channels/feishu/card-renderer.js";

test("Feishu final replies split without losing text and keep controls on the last card", () => {
  const text = `${"a".repeat(MAX_CARD_MARKDOWN_CHARS - 100)}\n\n${"b".repeat(500)}`;
  const parts = splitOutgoingMessage({
    title: "AI 助手",
    text,
    status: { state: "success", label: "done" },
    interaction: { type: "confirmation", confirmAction: "ok", cancelAction: "cancel", token: "t", confirmLabel: "OK", cancelLabel: "Cancel" },
  });
  assert.equal(parts.length, 2);
  assert.equal(parts.map((part) => part.text).join("\n\n"), text);
  assert.equal(parts[0]?.status, undefined);
  assert.equal(parts[0]?.interaction, undefined);
  assert.equal(parts[1]?.status?.state, "success");
  assert.equal(parts[1]?.interaction?.type, "confirmation");
});

test("Feishu auth cards do not embed submitted credentials", () => {
  const secret = JSON.stringify(buildSecretInputCard({
    purpose: "api_key",
    providerId: "openai",
    title: "OpenAI API Key",
    message: "Enter key",
  }));
  assert.match(secret, /password/);
  assert.doesNotMatch(secret, /sk-test-secret/);

  const select = JSON.stringify(buildRequestInputCard({
    type: "select",
    purpose: "authentication",
    providerId: "xai",
    title: "xAI",
    message: "Choose method",
    options: [{ label: "Subscription", value: "subscription" }, { label: "API Key", value: "api-key" }],
  }));
  assert.match(select, /select_static/);
  assert.match(select, /subscription/);

  const manual = JSON.stringify(buildRequestInputCard({
    type: "manual_code",
    purpose: "authentication",
    providerId: "openrouter",
    title: "OpenRouter",
    message: "Paste code",
  }));
  assert.match(manual, /auth_input/);
  assert.doesNotMatch(manual, /actual-auth-code/);
});

test("Feishu confirmation cards use semantic dialog text instead of hardcoded file-delivery copy", () => {
  const providerSave = JSON.stringify(buildFeishuCard({
    title: "确认供应商配置",
    text: "确认保存",
    interaction: {
      type: "confirmation",
      confirmAction: "provider.save",
      cancelAction: "provider.cancel",
      token: "pv_1",
      confirmLabel: "确认保存",
      cancelLabel: "取消",
      confirmTitle: "确认保存供应商配置",
      confirmText: "确认将供应商 my-proxy 写入配置？",
    },
  }));
  assert.match(providerSave, /确认保存供应商配置/);
  assert.doesNotMatch(providerSave, /确认发送文件/);

  const generic = JSON.stringify(buildFeishuCard({
    text: "操作确认",
    interaction: {
      type: "confirmation",
      confirmAction: "custom.ok",
      cancelAction: "custom.cancel",
      token: "t_1",
      confirmLabel: "继续",
      cancelLabel: "取消",
    },
  }));
  assert.match(generic, /确认执行此操作？/);
  assert.doesNotMatch(generic, /确认发送文件/);
});

test("Feishu actions cards render 2-column button rows with styles and action/value callback payloads", () => {
  const card = buildFeishuCard({
    title: "模型已切换",
    text: "当前模型：my-proxy/gpt-6-luna",
    interaction: {
      type: "actions",
      buttons: [
        { label: "设为个人默认", action: "model.select.default", value: "my-proxy/gpt-6-luna", style: "primary" },
        { label: "再换一个模型", action: "model.picker", value: "open", style: "default" },
        { label: "危险操作", action: "custom.danger", value: "x", style: "danger" },
      ],
    },
  }) as { body: { elements: Array<{ tag: string; columns?: Array<{ elements: Array<{ type: string; behaviors: Array<{ value: { action: string; value: string } }> }> }> }> } };

  const rows = card.body.elements.filter((el) => el.tag === "column_set");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.columns?.length, 2);
  assert.equal(rows[1]?.columns?.length, 1);
  assert.equal(rows[0]?.columns?.[0]?.elements[0]?.type, "primary_filled");
  assert.deepEqual(rows[0]?.columns?.[0]?.elements[0]?.behaviors[0]?.value, {
    action: "model.select.default",
    value: "my-proxy/gpt-6-luna",
  });
  assert.equal(rows[0]?.columns?.[1]?.elements[0]?.type, "default");
  assert.equal(rows[1]?.columns?.[0]?.elements[0]?.type, "danger_filled");
});

test("Feishu picker cards render footer action buttons and shell cards format status detail & summary cleanly", () => {
  const pickerCard = buildFeishuCard({
    title: "常用模型筛选",
    text: "已启用 2/3 个模型。",
    interaction: {
      type: "picker",
      action: "models.scope.toggle",
      placeholder: "选择模型切换启用状态",
      options: [{ label: "✓ 01 · [gw] gpt-6-luna", value: "gw/gpt-6-luna" }],
      actions: [
        { label: "保存当前选择", action: "models.scope.toggle", value: "__save__", style: "primary" },
        { label: "恢复全部模型", action: "models.scope.toggle", value: "__reset_save__", style: "default" },
      ],
    },
  }) as {
    body: {
      elements: Array<{
        tag: string;
        element_id?: string;
        columns?: Array<{ elements: Array<{ element_id: string; type: string; behaviors: Array<{ value: { action: string; value: string } }> }> }>;
      }>;
    };
  };

  assert.equal(pickerCard.body.elements.filter((el) => el.tag === "select_static").length, 1);
  const footerRows = pickerCard.body.elements.filter((el) => el.tag === "column_set");
  assert.equal(footerRows.length, 1);
  assert.equal(footerRows[0]?.columns?.[0]?.elements[0]?.element_id, "di_picker_act_0");
  assert.equal(footerRows[0]?.columns?.[0]?.elements[0]?.type, "primary_filled");
  assert.deepEqual(footerRows[0]?.columns?.[0]?.elements[0]?.behaviors[0]?.value, {
    action: "models.scope.toggle",
    value: "__save__",
  });
  assert.deepEqual(footerRows[0]?.columns?.[1]?.elements[0]?.behaviors[0]?.value, {
    action: "models.scope.toggle",
    value: "__reset_save__",
  });

  const shellCard = buildFeishuCard(
    {
      title: "Shell",
      text: "```text\n$ ls -a ~\n.\n..\nworkspace\n```",
      fallbackText: ".\n..\nworkspace",
      status: { state: "success", label: "已完成", detail: "退出 0 · 已入上下文" },
    },
    900,
  ) as {
    config: { summary: { content: string } };
    body: { elements: Array<{ tag: string; text?: { content: string } }> };
  };

  assert.doesNotMatch(shellCard.config.summary.content, /```/);
  assert.match(shellCard.config.summary.content, /^Shell：\$ ls -a ~/);
  const footer = shellCard.body.elements.find((el) => el.tag === "div");
  assert.equal(footer?.text?.content, "退出 0 · 已入上下文 · 0.9s");
});
