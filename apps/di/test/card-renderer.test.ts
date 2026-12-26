import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFeishuCard,
  buildPendingCard,
  buildRequestInputCard,
  buildSecretInputCard,
  deriveMarkdownExportFileName,
  FEISHU_EXPORT_REPLY_ACTION,
  hasActiveInteractiveControls,
  MAX_CARD_JSON_BYTES,
  MAX_CARD_MARKDOWN_CHARS,
  MAX_CARD_MARKDOWN_TABLES,
  shouldOfferExportReplyButton,
  splitOutgoingMessage,
} from "../src/channels/feishu/card-renderer.js";
import {
  BoundedLarkCache,
  BoundedReplyExportCache,
  FeishuPatchError,
  patchFeishuCard,
} from "../src/channels/feishu/feishu-adapter.js";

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
    body: { elements: Array<{ tag: string; content?: string; text?: { content: string; text_size?: string; text_color?: string } }> };
  };

  assert.doesNotMatch(shellCard.config.summary.content, /```/);
  assert.match(shellCard.config.summary.content, /^Shell：\$ ls -a ~/);
  // Self-explanatory Shell card omits the noisy bold "**Shell**" heading in body
  assert.equal(shellCard.body.elements[0]?.tag, "markdown");
  assert.doesNotMatch(shellCard.body.elements[0]?.content ?? "", /\*\*Shell\*\*/);
  const footer = shellCard.body.elements.find((el) => el.tag === "div");
  assert.equal(footer?.text?.content, "退出 0 · 已入上下文 · 0.9s");

  // Command cards render a subtle grey eyebrow; error cards render a red heading-4 title
  const commandCard = buildFeishuCard({
    title: "对话历史节点",
    text: "当前位置：命令：$ ls -a ~",
  }) as {
    body: { elements: Array<{ tag: string; content?: string; text?: { content: string; text_size?: string; text_color?: string } }> };
  };
  assert.equal(commandCard.body.elements[0]?.tag, "div");
  assert.equal(commandCard.body.elements[0]?.text?.content, "对话历史节点");
  assert.equal(commandCard.body.elements[0]?.text?.text_size, "notation");
  assert.equal(commandCard.body.elements[0]?.text?.text_color, "grey");
  assert.equal(commandCard.body.elements[1]?.tag, "markdown");
  assert.equal(commandCard.body.elements[1]?.content, "当前位置：命令：$ ls -a ~");

  const errorCard = buildFeishuCard({
    title: "命令执行失败",
    text: "参数无效",
    status: { state: "error", label: "失败" },
  }) as {
    body: { elements: Array<{ tag: string; text?: { content: string; text_size?: string; text_color?: string } }> };
  };
  assert.equal(errorCard.body.elements[0]?.tag, "div");
  assert.equal(errorCard.body.elements[0]?.text?.text_size, "heading-4");
  assert.equal(errorCard.body.elements[0]?.text?.text_color, "red");
});

test("Feishu fence-aware splitting preserves code blocks across cards and pending cards expose task-specific stop controls", () => {
  const codeLine = "const x = '1234567890';\n";
  const bigCode = `\`\`\`ts\n${codeLine.repeat(Math.ceil((MAX_CARD_MARKDOWN_CHARS + 400) / codeLine.length))}\`\`\``;
  const parts = splitOutgoingMessage({ title: "AI 助手", text: bigCode });
  assert.equal(parts.length, 2);
  assert.match(parts[0]!.text, /^```ts\n/);
  assert.match(parts[0]!.text, /\n```$/);
  assert.match(parts[1]!.text, /^```ts\n/);
  assert.match(parts[1]!.text, /\n```$/);

  const shellPending = buildPendingCard({
    text: "正在执行命令…",
    label: "执行中",
    abortable: true,
    stopLabel: "停止",
  }) as {
    body: {
      elements: Array<{
        tag: string;
        content?: string;
        columns?: Array<{
          elements: Array<{
            tag: string;
            element_id?: string;
            text?: { content: string };
            hover_tips?: { tag: string; content: string };
            behaviors?: Array<{ value: { action: string; value: string } }>;
            elements?: Array<{ tag: string; icon?: { tag: string; token: string; color?: string } }>;
          }>;
        }>;
      }>;
    };
  };
  assert.equal(shellPending.body.elements[0]?.content, "正在执行命令…");
  const footerRow = shellPending.body.elements.find((el) => el.tag === "column_set");
  assert.equal(footerRow?.columns?.[0]?.elements[0]?.text?.content, "执行中");
  const stopControl = footerRow?.columns?.[1]?.elements[0];
  assert.equal(stopControl?.tag, "interactive_container");
  assert.equal(stopControl?.element_id, "di_stop");
  assert.equal(stopControl?.hover_tips?.content, "停止生成");
  assert.deepEqual(stopControl?.elements?.[0]?.icon, {
    tag: "standard_icon",
    token: "stop_outlined",
    color: "grey",
  });
  assert.deepEqual(stopControl?.behaviors?.[0]?.value, {
    action: "chat.abort",
    value: "abort",
  });

  const compactPending = buildPendingCard({
    text: "正在压缩会话上下文…",
    label: "压缩中",
    abortable: false,
  }) as { body: { elements: Array<{ tag: string }> } };
  assert.equal(compactPending.body.elements.some((el) => el.tag === "column_set"), false);

  const authSecret = buildSecretInputCard({
    purpose: "api_key",
    providerId: "openai",
    title: "OpenAI API Key",
    message: "Enter key",
  }) as { body: { elements: Array<{ tag: string; text?: { content: string; text_size?: string; text_color?: string } }> } };
  assert.equal(authSecret.body.elements[0]?.tag, "div");
  assert.equal(authSecret.body.elements[0]?.text?.content, "OpenAI API Key");
  assert.equal(authSecret.body.elements[0]?.text?.text_size, "notation");
  assert.equal(authSecret.body.elements[0]?.text?.text_color, "grey");
});

test("Feishu Card 2.0 renders toggles, item_list, multi_picker, and native disabled freezing strictly", () => {
  // 1. Toggles -> native checker rows without empty markdown block
  const togglesMsg = {
    title: "个人设置",
    text: "",
    interaction: {
      type: "toggles" as const,
      items: [
        { label: "自动压缩上下文", checked: true, action: "settings.toggle", checkedValue: "autoCompact|on", uncheckedValue: "autoCompact|off" },
        { label: "允许发送图片给模型", checked: false, action: "settings.toggle", checkedValue: "blockImages|off", uncheckedValue: "blockImages|on" },
      ],
    },
  };
  assert.equal(hasActiveInteractiveControls(togglesMsg), true);
  const togglesCard = buildFeishuCard(togglesMsg) as {
    body: { elements: Array<{ tag: string; checked?: boolean; checked_style?: { show_strikethrough?: boolean }; behaviors?: Array<{ value: Record<string, string> }> }> };
  };
  assert.equal(togglesCard.body.elements.some((el) => el.tag === "markdown"), false);
  const checkers = togglesCard.body.elements.filter((el) => el.tag === "checker");
  assert.equal(checkers.length, 2);
  assert.equal(checkers[0]?.checked, true);
  assert.equal(checkers[0]?.checked_style?.show_strikethrough, false);
  assert.equal(checkers[1]?.behaviors?.[0]?.value.on, "blockImages|off");
  assert.equal(checkers[1]?.behaviors?.[0]?.value.off, "blockImages|on");
  assert.equal(checkers[1]?.behaviors?.[0]?.value.next, "blockImages|off");

  // Freezing toggles applies disabled + disabled_tips to every checker
  const frozenToggles = buildFeishuCard(togglesMsg, undefined, { disabled: true, disabledTip: "对话已继续" }) as {
    body: { elements: Array<{ tag: string; disabled?: boolean; disabled_tips?: { content: string }; behaviors?: unknown }> };
  };
  const frozenCheckers = frozenToggles.body.elements.filter((el) => el.tag === "checker");
  assert.ok(frozenCheckers.every((c) => c.disabled === true && c.disabled_tips?.content === "对话已继续" && c.behaviors === undefined));

  // 2. item_list -> per-row column_set with inline confirm buttons, global badge, and bottom addPicker
  const itemListMsg = {
    title: "供应商管理",
    text: "",
    interaction: {
      type: "item_list" as const,
      items: [
        { title: "my-proxy", subtitle: "30 模型 · 管理员配置", badge: "全局" },
        {
          title: "openai",
          subtitle: "API Key · 已认证",
          actions: [
            {
              label: "退出",
              action: "provider.logout.inline",
              value: "openai",
              style: "default" as const,
              confirm: { title: "确认退出登录", text: "删除已保存的 OpenAI 个人凭据？" },
            },
          ],
        },
        {
          title: "local-vllm",
          subtitle: "2 模型 · 未认证",
          actions: [
            { label: "登录", action: "provider.auth.select", value: "local-vllm", style: "primary" as const, disabled: true, disabledReason: "请在机器人私聊中认证" },
            { label: "删除", action: "provider.remove.inline", value: "local-vllm", style: "danger" as const },
          ],
        },
      ],
      addPicker: {
        action: "provider.auth.select",
        placeholder: "接入其他内置供应商…",
        options: [{ label: "Anthropic · API Key", value: "anthropic" }],
        disabled: true,
        disabledReason: "请在机器人私聊中认证",
      },
    },
  };
  assert.equal(hasActiveInteractiveControls(itemListMsg), true);
  const itemListCard = buildFeishuCard(itemListMsg) as {
    body: { elements: Array<Record<string, unknown>> };
  };
  const rows = itemListCard.body.elements.filter((el) => el.tag === "column_set");
  assert.equal(rows.length, 3);
  const addSelect = itemListCard.body.elements.find((el) => el.tag === "select_static");
  assert.equal(addSelect?.disabled, true);
  // Strict Card JSON 2.0: never emit disabled_tips on select_static
  assert.equal("disabled_tips" in (addSelect ?? {}), false);
  const serializedItemList = JSON.stringify(itemListCard);
  assert.match(serializedItemList, /确认退出登录/);
  assert.match(serializedItemList, /请在机器人私聊中认证/);

  // 3. multi_picker -> form + multi_select_static (submit button omits behaviors per JSON 2.0 spec)
  const multiMsg = {
    title: "常用模型（2/3）",
    text: "",
    interaction: {
      type: "multi_picker" as const,
      action: "models.scope.save",
      placeholder: "选择常用模型（可多选）",
      options: [
        { label: "[gw] gpt-6-luna", value: "gw/gpt-6-luna" },
        { label: "[gw] claude-sonnet-4-5", value: "gw/claude-sonnet-4-5" },
      ],
      selectedValues: ["gw/gpt-6-luna"],
      submitLabel: "保存",
      actions: [{ label: "恢复全部", action: "models.scope.toggle", value: "__reset_save__", style: "default" as const }],
    },
  };
  const multiCard = buildFeishuCard(multiMsg) as {
    body: { elements: Array<{ tag: string; elements?: Array<Record<string, unknown>> }> };
  };
  const form = multiCard.body.elements.find((el) => el.tag === "form");
  assert.ok(form);
  const multiSelect = form?.elements?.find((el) => el.tag === "multi_select_static");
  assert.deepEqual(multiSelect?.selected_values, ["gw/gpt-6-luna"]);
  const submitBtn = form?.elements?.find((el) => el.tag === "button");
  assert.equal(submitBtn?.form_action_type, "submit");
  assert.equal("behaviors" in (submitBtn ?? {}), false);

  // Freezing multi_picker disables multi_select_static without invalid disabled_tips
  const frozenMulti = buildFeishuCard(multiMsg, undefined, { disabled: true }) as {
    body: { elements: Array<{ tag: string; elements?: Array<Record<string, unknown>> }> };
  };
  const frozenForm = frozenMulti.body.elements.find((el) => el.tag === "form");
  const frozenMs = frozenForm?.elements?.find((el) => el.tag === "multi_select_static");
  assert.equal(frozenMs?.disabled, true);
  assert.equal("disabled_tips" in (frozenMs ?? {}), false);

  // 4. Locked confirmation & disabled secret card
  assert.equal(
    hasActiveInteractiveControls({
      title: "发送文件 · 已发送",
      text: "`a.pdf`",
      interaction: {
        type: "confirmation",
        confirmAction: "file.delivery.confirm",
        cancelAction: "file.delivery.cancel",
        token: "t",
        confirmLabel: "已发送",
        cancelLabel: "取消",
        disabled: true,
      },
    }),
    false,
  );
  const frozenSecret = JSON.stringify(
    buildSecretInputCard(
      { purpose: "api_key", providerId: "openai", title: "OpenAI API Key", message: "Enter key" },
      { disabled: true, statusNote: "已完成", submitLabel: "已保存" },
    ),
  );
  assert.match(frozenSecret, /"disabled":true/);
  assert.match(frozenSecret, /已保存/);

  // 5. Failed shell status renders in red
  const errShell = buildFeishuCard(
    { title: "Shell", text: "```text\n$ false\n```", status: { state: "error", label: "退出 1" } },
    700,
  ) as { body: { elements: Array<{ tag: string; text?: { content: string; text_color?: string } }> } };
  const errFooter = errShell.body.elements.find((el) => el.tag === "div");
  assert.equal(errFooter?.text?.content, "退出 1 · 0.7s");
  assert.equal(errFooter?.text?.text_color, "red");

  // 6. Strict Card JSON 2.0 option guards & compact single secondary picker action
  const singleDefaultPicker = buildFeishuCard({
    title: "切换模型 · 已切换",
    text: "",
    interaction: {
      type: "picker",
      action: "model.select",
      placeholder: "选择模型",
      selectedValue: "not-in-options",
      options: [{ label: "[gw] gpt-6-luna", value: "gw/gpt-6-luna" }],
      actions: [{ label: "设为默认", action: "model.select.default", value: "gw/gpt-6-luna", style: "default" }],
    },
  }) as { body: { elements: Array<Record<string, unknown>> } };
  const sel = singleDefaultPicker.body.elements.find((el) => el.tag === "select_static");
  assert.equal("initial_option" in (sel ?? {}), false);
  const compactDefaultBtn = singleDefaultPicker.body.elements.find((el) => el.tag === "button");
  assert.equal(compactDefaultBtn?.type, "default");
  assert.equal(compactDefaultBtn?.size, "small");
  assert.equal(compactDefaultBtn?.width, "default");

  const emptyMulti = buildFeishuCard({
    title: "常用模型",
    text: "无模型",
    interaction: {
      type: "multi_picker",
      action: "models.scope.save",
      placeholder: "选择",
      options: [],
      selectedValues: ["ghost/model"],
      submitLabel: "保存",
    },
  }) as { body: { elements: Array<Record<string, unknown>> } };
  assert.equal(emptyMulti.body.elements.some((el) => el.tag === "form"), false);

  const filteredSelectedMulti = buildFeishuCard({
    title: "常用模型",
    text: "",
    interaction: {
      type: "multi_picker",
      action: "models.scope.save",
      placeholder: "选择",
      options: [{ label: "A", value: "p/a" }],
      selectedValues: ["p/a", "p/outside-100"],
      submitLabel: "保存",
    },
  }) as { body: { elements: Array<{ tag: string; elements?: Array<Record<string, unknown>> }> } };
  const msEl = filteredSelectedMulti.body.elements.find((el) => el.tag === "form")?.elements?.find((el) => el.tag === "multi_select_static");
  assert.deepEqual(msEl?.selected_values, ["p/a"]);
});

test("Feishu card revision nonces prevent LarkChannel 128-char dedup from swallowing repeated card actions", () => {
  // Mirrors @larksuiteoapi/node-sdk cardActionId(action)
  const sdkActionId = (tag: string, name: string | undefined, option: string | undefined, value: unknown): string => {
    const serialized = typeof value === "string" ? value : JSON.stringify(value ?? "");
    return `${tag}|${name ?? ""}|${option ?? ""}|${serialized.slice(0, 128)}`;
  };

  // 1. Longest toggle key (enableSkillCommands): click 1 (off) -> click 2 (on) -> click 3 (off)
  const mkToggle = (checked: boolean, revision?: number) => {
    const card = buildFeishuCard(
      {
        title: "个人设置",
        text: "",
        interaction: {
          type: "toggles",
          items: [
            {
              label: "启用技能命令",
              checked,
              action: "settings.toggle",
              checkedValue: "enableSkillCommands|on",
              uncheckedValue: "enableSkillCommands|off",
            },
          ],
        },
      },
      undefined,
      revision !== undefined ? { revision } : undefined,
    ) as { body: { elements: Array<{ tag: string; name?: string; behaviors?: Array<{ value: Record<string, unknown> }> }> } };
    const chk = card.body.elements.find((el) => el.tag === "checker")!;
    return sdkActionId("checker", chk.name, undefined, chk.behaviors?.[0]?.value);
  };
  const toggleIds = new Set([mkToggle(true, 0), mkToggle(false, 1), mkToggle(true, 2)]);
  assert.equal(toggleIds.size, 3);

  // 2. Picker repeated selection (e.g. A -> B -> A)
  const mkPicker = (revision: number) => {
    const card = buildFeishuCard(
      {
        title: "切换模型",
        text: "",
        interaction: {
          type: "picker",
          action: "model.select",
          placeholder: "选择模型",
          options: [{ label: "A", value: "p/a" }],
        },
      },
      undefined,
      { revision },
    ) as { body: { elements: Array<{ tag: string; name?: string; behaviors?: Array<{ value: Record<string, unknown> }> }> } };
    const sel = card.body.elements.find((el) => el.tag === "select_static")!;
    return sdkActionId("select_static", sel.name, "p/a", sel.behaviors?.[0]?.value);
  };
  assert.notEqual(mkPicker(0), mkPicker(1));
  assert.notEqual(mkPicker(1), mkPicker(2));

  // 3. Multi-picker form submit button gets revision-scoped name
  const mkMultiSubmit = (revision: number) => {
    const card = buildFeishuCard(
      {
        title: "常用模型",
        text: "",
        interaction: {
          type: "multi_picker",
          action: "models.scope.save",
          placeholder: "选择",
          options: [{ label: "A", value: "p/a" }],
          selectedValues: ["p/a"],
          submitLabel: "保存",
        },
      },
      undefined,
      { revision },
    ) as { body: { elements: Array<{ tag: string; elements?: Array<{ tag: string; name?: string }> }> } };
    const btn = card.body.elements.find((el) => el.tag === "form")?.elements?.find((el) => el.tag === "button")!;
    return sdkActionId("button", btn.name, undefined, undefined);
  };
  assert.notEqual(mkMultiSubmit(0), mkMultiSubmit(1));

  // 4. Restored item_list card after auth cancel allows retrying the same provider row button
  const mkProviderLogin = (revision: number) => {
    const card = buildFeishuCard(
      {
        title: "供应商管理",
        text: "",
        interaction: {
          type: "item_list",
          items: [
            {
              title: "openai",
              subtitle: "未认证",
              actions: [{ label: "登录", action: "provider.auth.select", value: "openai", style: "primary" }],
            },
          ],
        },
      },
      undefined,
      { revision },
    ) as {
      body: {
        elements: Array<{
          tag: string;
          columns?: Array<{ elements: Array<{ tag: string; behaviors?: Array<{ value: Record<string, unknown> }> }> }>;
        }>;
      };
    };
    const row = card.body.elements.find((el) => el.tag === "column_set")!;
    const btn = row.columns![1]!.elements[0]!;
    return sdkActionId("button", undefined, undefined, btn.behaviors?.[0]?.value);
  };
  assert.notEqual(mkProviderLogin(0), mkProviderLogin(1));
});

test("Feishu card renderer enforces UTF-8 byte budget, preserves code indentation, and sets update_multi on auth cards", () => {
  // 1. Chinese UTF-8 text (~36 KB > 24 KB limit) splits cleanly within byte budget with zero loss
  const chineseText = "汉".repeat(12_000);
  const parts = splitOutgoingMessage({ title: "AI 助手", text: chineseText });
  assert.ok(parts.length >= 2, `expected >= 2 parts for 36KB Chinese text, got ${parts.length}`);
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part.text, "utf8") <= 24_000);
  }
  assert.equal(parts.map((part) => part.text).join(""), chineseText);

  // 2. Code block split preserves leading indentation on lines after the split
  const indentedLine = "    const value = 'abcdefghijklmnopqrstuvwxyz0123456789';\n";
  const indentedCode = `\`\`\`ts\n${indentedLine.repeat(500)}\`\`\``;
  const codeParts = splitOutgoingMessage({ title: "AI 助手", text: indentedCode });
  assert.ok(codeParts.length >= 2);
  assert.match(codeParts[1]!.text, /^```ts\n    const value = /);

  // 3. Auth cards set update_multi: true and clamp input max_length to Feishu's 1000-char limit
  const secretCard = buildSecretInputCard({
    purpose: "api_key",
    providerId: "openai",
    title: "OpenAI API Key",
    message: "Enter key",
    maxLength: 5000,
  }) as {
    config: { update_multi: boolean };
    body: { elements: Array<{ tag: string; elements?: Array<{ tag: string; max_length?: number }> }> };
  };
  assert.equal(secretCard.config.update_multi, true);
  const secretInput = secretCard.body.elements.find((e) => e.tag === "form")?.elements?.find((e) => e.tag === "input");
  assert.equal(secretInput?.max_length, 1000);

  const reqCard = buildRequestInputCard({
    type: "manual_code",
    purpose: "authentication",
    providerId: "openrouter",
    title: "OpenRouter",
    message: "Paste code",
    maxLength: 5000,
  }) as {
    config: { update_multi: boolean };
    body: { elements: Array<{ tag: string; elements?: Array<{ tag: string; max_length?: number }> }> };
  };
  assert.equal(reqCard.config.update_multi, true);
  const reqInput = reqCard.body.elements.find((e) => e.tag === "form")?.elements?.find((e) => e.tag === "input");
  assert.equal(reqInput?.max_length, 1000);

  // Revisioned auth card rotates submit button name and surfaces validation hint on retry
  const retrySecret = JSON.stringify(
    buildSecretInputCard(
      { purpose: "api_key", providerId: "openai", title: "OpenAI API Key", message: "Enter key" },
      { revision: 2, validationHint: "输入内容不能为空，请重新输入。" },
    ),
  );
  assert.match(retrySecret, /"name":"di_secret_submit_2"/);
  assert.match(retrySecret, /输入内容不能为空/);

  // 4. Empty text with status footer does not produce a leading hr divider
  const emptyBodyCard = buildFeishuCard({
    text: "",
    status: { state: "info", label: "已完成" },
  }) as { body: { elements: Array<{ tag: string }> } };
  assert.ok(emptyBodyCard.body.elements.length > 0);
  assert.notEqual(emptyBodyCard.body.elements[0]?.tag, "hr");
});

test("Feishu card renderer enforces final Card 2.0 JSON byte limit and 4-table limit without losing content", () => {
  // 1. Dense JSON-escapable quotes (20,000 raw bytes -> >40,000 serialized JSON bytes) split under MAX_CARD_JSON_BYTES
  const quoteHeavy = '"'.repeat(20_000);
  const quoteParts = splitOutgoingMessage(
    {
      title: "AI 助手",
      text: quoteHeavy,
      status: {
        state: "success",
        label: "已完成",
        fields: [
          { label: "模型", value: "my-proxy/gemini-4-neon" },
          { label: "上下文", value: "12.5k / 200k (6%)" },
        ],
      },
    },
    43_000,
  );
  assert.ok(quoteParts.length >= 2, `expected >= 2 cards for 20k quotes, got ${quoteParts.length}`);
  assert.equal(quoteParts.map((part) => part.text).join(""), quoteHeavy);
  for (const part of quoteParts) {
    const card = buildFeishuCard(part, part.status ? 43_000 : undefined);
    const bytes = Buffer.byteLength(JSON.stringify(card), "utf8");
    assert.ok(bytes <= MAX_CARD_JSON_BYTES, `card JSON ${bytes} exceeded ${MAX_CARD_JSON_BYTES}`);
  }

  // 2. Streaming buildFeishuCard also caps quote-heavy snapshots strictly under MAX_CARD_JSON_BYTES
  const streamingCard = buildFeishuCard(
    {
      text: quoteHeavy,
      status: { state: "processing", label: "生成中" },
      interaction: {
        type: "actions",
        buttons: [{ label: "停止", action: "chat.abort", value: "abort", style: "default" }],
      },
    },
    43_000,
  );
  const streamingBytes = Buffer.byteLength(JSON.stringify(streamingCard), "utf8");
  assert.ok(streamingBytes <= MAX_CARD_JSON_BYTES, `streaming card JSON ${streamingBytes} exceeded ${MAX_CARD_JSON_BYTES}`);

  // 3. Guides with >4 Markdown tables split cleanly before the 5th table; tables inside code fences do not count
  const makeTable = (idx: number) => `### 表 ${idx}\n\n| 列A | 列B |\n| --- | --- |\n| v${idx}a | v${idx}b |`;
  const fencedTable = "```md\n| not | counted |\n| --- | --- |\n| a | b |\n```";
  const sixTablesDoc = [
    fencedTable,
    makeTable(1),
    makeTable(2),
    makeTable(3),
    makeTable(4),
    makeTable(5),
    makeTable(6),
  ].join("\n\n");
  const tableParts = splitOutgoingMessage({ title: "AI 助手", text: sixTablesDoc });
  assert.equal(tableParts.length, 2);
  assert.match(tableParts[0]!.text, /表 4/);
  assert.doesNotMatch(tableParts[0]!.text, /表 5/);
  assert.match(tableParts[1]!.text, /\| 列A \| 列B \|/);
  assert.match(tableParts[1]!.text, /v5a/);
  assert.match(tableParts[1]!.text, /v6b/);

  // Streaming truncation clips before the 5th table so intermediate PATCHes never hit Feishu 230099
  const streamingTables = buildFeishuCard(
    { text: sixTablesDoc, status: { state: "processing", label: "生成中" } },
    10_000,
  ) as { body: { elements: Array<{ tag: string; content?: string }> } };
  const md = streamingTables.body.elements.find((el) => el.tag === "markdown")?.content ?? "";
  assert.match(md, /v4b/);
  assert.doesNotMatch(md, /v5a/);
  assert.match(md, /最终结果将分卡发送/);
  assert.ok(MAX_CARD_MARKDOWN_TABLES === 4);
});

test("patchFeishuCard detects HTTP-200 non-zero Feishu business codes and retries only transient errors", async () => {
  // 1. Non-zero business code 230025 throws immediately without retrying
  let attempts = 0;
  await assert.rejects(
    patchFeishuCard(
      {
        patchRaw: async () => {
          attempts += 1;
          return { code: 230025, msg: "The length of the message content reaches its limit" };
        },
      },
      "om_1",
      { schema: "2.0" },
      { retries: 2, retryBaseDelayMs: 1 },
    ),
    (err: unknown) => err instanceof FeishuPatchError && err.feishuCode === 230025 && !err.retryable,
  );
  assert.equal(attempts, 1);

  // 2. Rate-limit business code 230020 retries and succeeds when subsequent call returns code=0
  attempts = 0;
  await patchFeishuCard(
    {
      patchRaw: async () => {
        attempts += 1;
        if (attempts < 3) return { code: 230020, msg: "This operation triggers the frequency limit" };
        return { code: 0, msg: "success" };
      },
    },
    "om_2",
    { schema: "2.0" },
    { retries: 2, retryBaseDelayMs: 1 },
  );
  assert.equal(attempts, 3);

  // 3. Permanent card schema rejection 230099 via Axios error does not retry
  attempts = 0;
  await assert.rejects(
    patchFeishuCard(
      {
        patchRaw: async () => {
          attempts += 1;
          throw { response: { status: 400, data: { code: 230099, msg: "Failed to create card content" } }, message: "Bad Request" };
        },
      },
      "om_3",
      { schema: "2.0" },
      { retries: 2, retryBaseDelayMs: 1 },
    ),
    (err: unknown) => err instanceof FeishuPatchError && err.feishuCode === 230099 && !err.retryable,
  );
  assert.equal(attempts, 1);
});

test("Feishu reply export button uses pure cloud-download_outlined icon, derives safe filenames, and bounds cache memory", () => {
  const aiReply = {
    title: "AI 助手",
    text: "# pi 入门上手与深度定制指南\n\n正文内容",
    status: {
      state: "success" as const,
      label: "已完成",
      fields: [
        { label: "模型", value: "my-proxy/gemini-4-neon" },
        { label: "上下文", value: "7.6k/128k（5.9%）" },
      ],
    },
  };
  assert.equal(shouldOfferExportReplyButton(aiReply), true);
  assert.equal(
    shouldOfferExportReplyButton({
      ...aiReply,
      title: "上下文已压缩",
    }),
    false,
  );
  assert.equal(
    shouldOfferExportReplyButton({
      ...aiReply,
      interaction: {
        type: "confirmation",
        confirmAction: "file.delivery.confirm",
        cancelAction: "file.delivery.cancel",
        token: "t1",
        confirmLabel: "发送",
        cancelLabel: "取消",
      },
    }),
    false,
  );

  const card = buildFeishuCard(aiReply, 12_300, { showExportReplyButton: true }) as {
    body: {
      elements: Array<{
        tag: string;
        columns?: Array<{
          elements: Array<{
            tag: string;
            element_id?: string;
            text?: { content: string };
            hover_tips?: { content: string };
            behaviors?: Array<{ value: { action: string; value: string } }>;
            elements?: Array<{ tag: string; icon?: { tag: string; token: string; color?: string } }>;
          }>;
        }>;
      }>;
    };
  };
  const footerRow = card.body.elements.find((el) => el.tag === "column_set");
  assert.equal(footerRow?.columns?.[0]?.elements[0]?.text?.content, "gemini-4-neon · 7.6k/128k · 12.3s");

  // Unknown context usage is omitted cleanly; nested provider/vendor/model keeps vendor/model
  const noContextCard = buildFeishuCard(
    {
      title: "AI 助手",
      text: "ok",
      status: {
        state: "success",
        label: "已完成",
        fields: [
          { label: "模型", value: "openrouter/anthropic/claude-sonnet-4-5" },
          { label: "上下文", value: "暂不可用" },
        ],
      },
    },
    3_200,
  ) as { body: { elements: Array<{ tag: string; text?: { content: string } }> } };
  const noContextFooter = noContextCard.body.elements.find((el) => el.tag === "div");
  assert.equal(noContextFooter?.text?.content, "anthropic/claude-sonnet-4-5 · 3.2s");
  const exportControl = footerRow?.columns?.[1]?.elements[0];
  assert.equal(exportControl?.tag, "interactive_container");
  assert.equal(exportControl?.element_id, "di_export_md");
  assert.equal(exportControl?.hover_tips?.content, "导出 Markdown 文件");
  assert.deepEqual(exportControl?.elements?.[0]?.icon, {
    tag: "standard_icon",
    token: "cloud-download_outlined",
    color: "grey",
  });
  assert.deepEqual(exportControl?.behaviors?.[0]?.value, {
    action: FEISHU_EXPORT_REPLY_ACTION,
    value: "markdown",
  });

  // Filename derivation uses first heading (outside code fences) or falls back to timestamp
  assert.equal(
    deriveMarkdownExportFileName("```md\n# fenced\n```\n\n# `pi` 深度/定制: 指南\n"),
    "pi-深度-定制-指南.md",
  );
  assert.equal(
    deriveMarkdownExportFileName("没有标题的普通回复", new Date(2026, 11, 25, 22, 30, 5)),
    "reply-20261225-223005.md",
  );

  // BoundedReplyExportCache enforces LRU count, total byte budget, and TTL
  const cache = new BoundedReplyExportCache(2, 20, 15, 1_000);
  cache.set("m1", "1234567890", 0); // 10 B
  cache.set("m2", "abcdefghij", 10); // 10 B -> total 20 B
  assert.equal(cache.get("m1", 20), "1234567890"); // refresh m1 -> m2 becomes oldest
  cache.set("m3", "ZZZZZZZZZZ", 30); // evicts m2
  assert.equal(cache.get("m2", 40), undefined);
  assert.equal(cache.get("m1", 40), "1234567890");
  assert.equal(cache.get("m3", 40), "ZZZZZZZZZZ");
  assert.equal(cache.get("m1", 1_001), undefined); // expired after TTL

  // Nested 4-backtick code fences do not fool heading extraction, and >2 MiB replies omit export icon
  assert.equal(
    deriveMarkdownExportFileName("````md\n```md\n# inner\n```\n````\n\n# 真实标题 🚀\n"),
    "真实标题-🚀.md",
  );
  assert.equal(
    shouldOfferExportReplyButton({
      title: "AI 助手",
      text: "a".repeat(2 * 1024 * 1024 + 1),
      status: { state: "success", label: "已完成", fields: [{ label: "模型", value: "p/m" }] },
    }),
    false,
  );
});

test("buildFeishuCard shrinks JSON-escaped payloads strictly under 28 KB and BoundedLarkCache isolates bots", async () => {
  // 1. Quotes & ANSI escapes expand heavily in JSON; buildFeishuCard must still stay <= MAX_CARD_JSON_BYTES
  for (const text of ['"'.repeat(14_200), "\x1b".repeat(5_050)]) {
    const card = buildFeishuCard({
      title: "Shell",
      text,
      status: { state: "processing", label: "执行中" },
    });
    const bytes = Buffer.byteLength(JSON.stringify(card), "utf8");
    assert.ok(bytes <= MAX_CARD_JSON_BYTES, `expected <= ${MAX_CARD_JSON_BYTES}, got ${bytes}`);
  }

  // 2. BoundedLarkCache isolates multi-bot instances, enforces maxEntries LRU, and preserves Symbol keys
  const botA = new BoundedLarkCache(2);
  const botB = new BoundedLarkCache(2);
  const symToken = Symbol("CTenantAccessToken");
  await botA.set(symToken, "t-secret-a", Date.now() + 60_000);
  await botA.set("msg_1", true, Date.now() + 60_000, { namespace: "channel:seen" });
  assert.equal(await botB.get("msg_1", { namespace: "channel:seen" }), undefined);

  await botA.set("msg_2", true, Date.now() + 60_000, { namespace: "channel:seen" });
  await botA.set("msg_3", true, Date.now() + 60_000, { namespace: "channel:seen" });
  assert.equal(botA.size, 2);
  assert.equal(await botA.get("msg_1", { namespace: "channel:seen" }), undefined);
  assert.equal(await botA.get(symToken), "t-secret-a");
});
