import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderManagement, ProviderProtocol } from "../src/index.js";

function assertProtocol(value: string): asserts value is ProviderProtocol {
  assert.ok([
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
  ].includes(value));
}

/** 基础结构符合性；具体实现还需追加保存回滚、发现网络边界和认证状态集成测试。 */
async function runProviderConformance(provider: ProviderManagement): Promise<void> {
  assert.ok(provider.id.trim());
  for (const item of await provider.list("provider-test-user")) {
    assert.ok(item.id.trim());
    if (item.protocol) assertProtocol(item.protocol);
    assert.ok(Array.isArray(item.models));
  }
  if (!provider.capabilities.customProviders) {
    await assert.rejects(
      provider.prepareAuto("provider-test-user", "add", "example", "https://example.com", []),
    );
  }
}

test("ProviderManagement port supports capability-driven implementations", async () => {
  const provider: ProviderManagement = {
    id: "none",
    capabilities: { list: true, customProviders: false, builtInOverrides: false, discovery: false },
    async list() { return []; },
    async get() { return undefined; },
    async prepareAuto() { throw new Error("unsupported"); },
    async chooseProtocol() { throw new Error("unsupported"); },
    async commit() { throw new Error("unsupported"); },
    cancel() { return false; },
    async remove() { return false; },
  };
  await runProviderConformance(provider);
});
