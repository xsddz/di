import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { PiService } from "../src/index.js";

test("global config administration manages custom providers, built-in overrides, credentials and default model", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-global-config-"));
  const service = new PiService({ dataDir });
  try {
    const initial = await service.admin.getModelStatus();
    assert.equal(initial.configError, undefined);
    assert.equal(initial.customProviders.length, 0);

    // 1. Add custom global provider
    const added = await service.admin.setCustomProvider({
      id: "my-proxy",
      name: "My Proxy",
      baseUrl: "https://proxy.example.com/v1/",
      protocol: "openai-completions",
      models: [{ id: "model-a", reasoning: true, input: ["text", "image"], contextWindow: 128000, maxTokens: 16384 }],
    });
    assert.equal(added.id, "my-proxy");
    assert.equal(added.baseUrl, "https://proxy.example.com/v1");
    assert.deepEqual(added.models, ["model-a"]);
    assert.equal(added.authConfigured, false);

    // 2. Add & remove model on custom provider
    const withSecond = await service.admin.addProviderModel("my-proxy", { id: "model-b", name: "Model B" });
    assert.deepEqual(withSecond.models, ["model-a", "model-b"]);
    const afterRemove = await service.admin.removeProviderModel("my-proxy", "model-a");
    assert.deepEqual(afterRemove.models, ["model-b"]);

    // 3. Built-in provider override
    const overridden = await service.admin.setBuiltInOverride("openai", "https://openai-proxy.example.com/v1");
    assert.equal(overridden.id, "openai");
    assert.equal(overridden.builtInOverride, true);

    // 4. Reject adding custom provider with built-in name
    await assert.rejects(
      service.admin.setCustomProvider({
        id: "anthropic",
        baseUrl: "https://example.com",
        protocol: "anthropic-messages",
        models: [{ id: "x" }],
      }),
      /内置供应商/,
    );

    // 5. Set global API key with 0600 permissions
    const keyResult = await service.admin.setApiKey("my-proxy", "sk-global-test-only");
    assert.equal(keyResult.recognized, true);
    assert.equal(keyResult.availableModelsCount, 1);
    if (process.platform !== "win32") {
      const info = await stat(service.userSpace.globalAuthPath());
      assert.equal(info.mode & 0o077, 0);
    }

    // 6. Set global default model
    const def = await service.admin.setDefaultModel("my-proxy/model-b");
    assert.equal(def.defaultModel, "my-proxy/model-b");
    assert.equal(def.authenticated, true);

    // 7. Verify AdminService text commands
    const listText = await service.admin.execute("model list");
    assert.match(listText, /my-proxy\/model-b \[已就绪\]/);
    assert.match(listText, /my-proxy \[openai-completions · 已认证\]/);
    assert.match(await service.admin.execute("auth list"), /my-proxy \(api_key\)/);
    assert.doesNotMatch(await service.admin.execute("auth list"), /sk-global-test-only/);

    // 8. Clear default model, remove credential & provider
    assert.match(await service.admin.execute("model default --clear"), /已清除/);
    assert.match(await service.admin.execute("auth remove my-proxy"), /已删除/);
    assert.match(await service.admin.execute("provider remove my-proxy"), /已删除/);
    assert.equal((await service.admin.listCredentials()).length, 0);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("corrupt global models.json reports explicit parse error instead of silent fallback", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-corrupt-config-"));
  const service = new PiService({ dataDir });
  try {
    await mkdir(dirname(service.userSpace.globalModelsPath()), { recursive: true });
    await writeFile(service.userSpace.globalModelsPath(), "{ invalid json", "utf-8");

    const status = await service.admin.getModelStatus();
    assert.match(status.configError ?? "", /JSON 语法错误/);
    await assert.rejects(service.config.resolveModelsPath("u_any"), /JSON 语法错误/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("runtime recovers when persisted user default model is removed and refreshes when global config changes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-model-recovery-"));
  const service = new PiService({ dataDir });
  try {
    await service.admin.setCustomProvider({
      id: "p1",
      baseUrl: "http://127.0.0.1:9/v1",
      protocol: "openai-completions",
      models: [{ id: "m1" }],
    });
    await service.admin.setApiKey("p1", "test-key-1");
    await service.admin.setDefaultModel("p1/m1");

    const user = await service.getLocalUser();
    await service.userSpace.ensureHome(user.userId);
    // Simulate stale user settings referencing a deleted model
    await writeFile(
      join(service.userSpace.agentDir(user.userId), "settings.json"),
      JSON.stringify({ defaultProvider: "removed-provider", defaultModel: "removed-model" }),
      "utf-8",
    );

    const first = await service.handleUserMessage(user, "/model");
    assert.match(first.text, /p1\/m1/);

    // Now update global config externally while runtime is cached in service
    const externalAdmin = new PiService({ dataDir });
    try {
      await externalAdmin.admin.addProviderModel("p1", { id: "m2" });
    } finally {
      await externalAdmin.shutdown();
    }

    // Cached runtime automatically detects global models.json change and sees p1/m2
    const refreshed = await service.handleUserMessage(user, "/model");
    assert.match(refreshed.fallbackText ?? refreshed.text, /p1\/m2/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("PiProviderManagement persists pending drafts across separate service instances", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-provider-persist-"));
  const serviceA = new PiService({ dataDir });
  const serviceB = new PiService({ dataDir });
  try {
    const user = await serviceA.getLocalUser();
    await serviceA.userSpace.ensureHome(user.userId);

    const step1 = await serviceA.provider.prepareAuto(
      user.userId,
      "add",
      "custom-cli",
      "http://127.0.0.1:11434/v1",
      ["qwen2.5"],
    );
    assert.equal(step1.kind, "protocol-choice");

    // Continue in a completely separate PiService instance (simulating separate `di ask` invocations)
    const step2 = await serviceB.provider.chooseProtocol(user.userId, step1.token, "openai-chat");
    assert.equal(step2.kind, "draft");
    assert.equal(step2.providerId, "custom-cli");

    const committed = await serviceA.provider.commit(user.userId, step2.token);
    assert.equal(committed.id, "custom-cli");
    assert.deepEqual(committed.models.map((item) => item.id), ["qwen2.5"]);
  } finally {
    await serviceA.shutdown();
    await serviceB.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
