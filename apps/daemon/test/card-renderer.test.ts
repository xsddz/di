import assert from "node:assert/strict";
import test from "node:test";
import { buildRequestInputCard, buildSecretInputCard } from "../src/channels/feishu/card-renderer.js";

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
