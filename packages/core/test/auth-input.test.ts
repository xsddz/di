import assert from "node:assert/strict";
import test from "node:test";
import { requestAuthenticationInput } from "../src/index.js";
import type { PlatformRequestContext } from "../src/index.js";

const method = { providerId: "test", providerName: "Test", type: "oauth" as const };

test("authentication prompts use request-level secret and ordinary input controls", async () => {
  const calls: string[] = [];
  const context: PlatformRequestContext = {
    async requestSecret(request) {
      calls.push(`secret:${request.providerId}`);
      return "secret-value";
    },
    async requestInput(request) {
      calls.push(`${request.type}:${request.providerId}`);
      if (request.type === "select") {
        assert.deepEqual(request.options?.map((option) => option.value), ["a", "b"]);
      }
      return `${request.type}-value`;
    },
  };

  assert.equal(await requestAuthenticationInput({ type: "secret", message: "key" }, method, context), "secret-value");
  assert.equal(await requestAuthenticationInput({
    type: "select",
    message: "choose",
    options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
  }, method, context), "select-value");
  assert.equal(await requestAuthenticationInput({ type: "text", message: "domain" }, method, context), "text-value");
  assert.equal(await requestAuthenticationInput({ type: "manual_code", message: "code" }, method, context), "manual_code-value");
  assert.deepEqual(calls, ["secret:test", "select:test", "text:test", "manual_code:test"]);
});

test("single select option is automatic and unsupported controls fail safely", async () => {
  assert.equal(await requestAuthenticationInput({
    type: "select",
    message: "choose",
    options: [{ id: "only", label: "Only" }],
  }, method, undefined), "only");
  await assert.rejects(
    requestAuthenticationInput({ type: "manual_code", message: "code" }, method, undefined),
    /不支持请求级输入/,
  );
});
