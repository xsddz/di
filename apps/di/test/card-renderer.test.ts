import assert from "node:assert/strict";
import test from "node:test";
import { buildRequestInputCard, buildSecretInputCard, MAX_CARD_MARKDOWN_CHARS, splitOutgoingMessage } from "../src/channels/feishu/card-renderer.js";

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
