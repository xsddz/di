import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PiService } from "../src/index.js";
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
    async reset() { return false; },
  };
  await runProviderConformance(provider);
});

test("pi provider reset only removes built-in override and preserves credentials", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-provider-reset-"));
  const service = new PiService({ dataDir });
  try {
    const user = await service.getLocalUser();
    const modelsPath = service.userSpace.userModelsPath(user.userId);
    const authPath = service.userSpace.userAuthPath(user.userId);
    await mkdir(dirname(modelsPath), { recursive: true });
    await writeFile(modelsPath, JSON.stringify({ providers: { openai: { baseUrl: "https://example.com/v1" }, custom: { baseUrl: "https://example.com/v1", api: "openai-completions", models: [{ id: "m" }] } } }));
    await writeFile(authPath, JSON.stringify({ openai: { type: "api_key", key: "test-only" } }));
    assert.equal((await service.provider.get(user.userId, "openai"))?.builtInOverride, true);
    assert.equal(await service.provider.reset(user.userId, "openai"), true);
    const saved = JSON.parse(await readFile(modelsPath, "utf8")) as { providers: Record<string, unknown> };
    assert.equal(saved.providers.openai, undefined);
    assert.ok(saved.providers.custom);
    assert.match(await readFile(authPath, "utf8"), /test-only/);
    await assert.rejects(service.provider.reset(user.userId, "custom"), /不能 reset/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
