import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { PiService, type ChannelInstanceProfile } from "../src/index.js";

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
    assert.equal(first.interaction?.type, "picker");
    assert.equal(first.interaction.selectedValue, "p1/m1");
    assert.match(first.fallbackText ?? first.text, /p1\/m1/);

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

test("channel instance profiles customize default model, system prompt, tools and templates per bot", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-instance-profile-"));
  const templateDir = join(dataDir, "config", "templates", "reviewer");
  await mkdir(join(templateDir, "skills", "audit"), { recursive: true });
  await writeFile(join(templateDir, "AGENTS.md"), "# Reviewer Guide\n", "utf-8");
  await writeFile(join(templateDir, "skills", "audit", "SKILL.md"), "---\nname: audit\ndescription: audit\n---\n", "utf-8");

  let reviewerPrompt: string | undefined = "你是严格的代码评审机器人。";
  const profiles = (platform: string, instanceId: string): ChannelInstanceProfile | undefined => {
    if (platform !== "feishu") return undefined;
    if (instanceId === "reviewer") {
      return {
        defaultModel: "p1/m2",
        systemPrompt: reviewerPrompt,
        defaultTools: ["read", "grep", "find", "ls"],
        templateDir,
      };
    }
    return undefined;
  };

  const service = new PiService({ dataDir, resolveInstanceProfile: profiles });
  try {
    await service.admin.setCustomProvider({
      id: "p1",
      baseUrl: "http://127.0.0.1:9/v1",
      protocol: "openai-completions",
      models: [{ id: "m1" }, { id: "m2" }],
    });
    await service.admin.setApiKey("p1", "test-key");
    await service.admin.setDefaultModel("p1/m1");

    // 1. Initialize user on default bot -> gets global default p1/m1
    await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "default",
      platformUserId: "ou_u1",
      text: "/init alice",
    });
    const defaultModelRes = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "default",
      platformUserId: "ou_u1",
      text: "/model",
    });
    assert.equal(defaultModelRes.interaction?.type, "picker");
    assert.equal(defaultModelRes.interaction.selectedValue, "p1/m1");
    assert.match(defaultModelRes.fallbackText ?? defaultModelRes.text, /当前模型：p1\/m1/);

    // 2. Initialize user on reviewer bot -> gets reviewer profile (p1/m2, APPEND_SYSTEM.md, defaultTools, template files)
    await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "reviewer",
      platformUserId: "ou_u1",
      text: "/init alice",
    });
    const reviewerModelRes = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "reviewer",
      platformUserId: "ou_u1",
      text: "/model",
    });
    assert.equal(reviewerModelRes.interaction?.type, "picker");
    assert.equal(reviewerModelRes.interaction.selectedValue, "p1/m2");
    assert.match(reviewerModelRes.fallbackText ?? reviewerModelRes.text, /当前模型：p1\/m2/);

    const reviewerIdentity = await service.identity.resolveIdentityOrCreate("feishu", "reviewer", "ou_u1");
    const agentDir = service.userSpace.agentDir(reviewerIdentity.user.userId);
    assert.match(await readFile(join(agentDir, "APPEND_SYSTEM.md"), "utf-8"), /严格的代码评审机器人/);
    assert.equal(await readFile(join(agentDir, "AGENTS.md"), "utf-8"), "# Reviewer Guide\n");
    assert.match(await readFile(join(agentDir, "skills", "audit", "SKILL.md"), "utf-8"), /name: audit/);
    const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf-8")) as { defaultTools?: string[] };
    assert.deepEqual(settings.defaultTools, ["read", "grep", "find", "ls"]);

    // 3. Updating managed systemPrompt propagates, while user-edited files are not overwritten
    await writeFile(join(agentDir, "AGENTS.md"), "# User Customized\n", "utf-8");
    reviewerPrompt = "已更新为安全审计角色。";
    await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "reviewer",
      platformUserId: "ou_u1",
      text: "/help",
    });
    assert.match(await readFile(join(agentDir, "APPEND_SYSTEM.md"), "utf-8"), /安全审计角色/);
    assert.equal(await readFile(join(agentDir, "AGENTS.md"), "utf-8"), "# User Customized\n");

    // 4. Clearing systemPrompt removes managed file cleanly
    reviewerPrompt = undefined;
    await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "reviewer",
      platformUserId: "ou_u1",
      text: "/help",
    });
    await assert.rejects(readFile(join(agentDir, "APPEND_SYSTEM.md"), "utf-8"));
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("PiConfigService preserves global baseUrl on non-baseUrl user entries and refreshes global OAuth in none mode", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-global-merge-"));
  const service = new PiService({ dataDir });
  try {
    await service.admin.setBuiltInOverride("openai", "https://corp-gateway.internal/v1");
    await service.admin.setApiKey("openai", "sk-corp-global");

    const user = (await service.identity.resolveIdentityOrCreate("local", "cli", "u-merge")).user;
    await service.userSpace.ensureHome(user.userId);
    // User defines extra headers/compat for openai WITHOUT baseUrl -> must keep corporate baseUrl!
    await writeFile(
      service.userSpace.userModelsPath(user.userId),
      JSON.stringify({ providers: { openai: { headers: { "x-custom": "1" } } } }, null, 2),
      "utf-8",
    );
    const mergedPath = await service.config.resolveModelsPath(user.userId);
    assert.ok(mergedPath);
    const merged = JSON.parse(await readFile(mergedPath, "utf-8")) as {
      providers: Record<string, { baseUrl?: string; headers?: Record<string, string> }>;
    };
    assert.equal(merged.providers.openai?.baseUrl, "https://corp-gateway.internal/v1");
    assert.equal(merged.providers.openai?.headers?.["x-custom"], "1");

    // Global OAuth credential refresh via user PiCredentialStore updates global auth.json and NEVER writes to user auth.json
    await writeFile(
      service.userSpace.globalAuthPath(),
      JSON.stringify({
        "oauth-demo": {
          type: "oauth",
          access: "old-access",
          refresh: "old-refresh",
          expires: Date.now() - 1000,
        },
      }),
      "utf-8",
    );
    const store = service.config.createCredentialStore(user.userId);
    const refreshed = await store.modify("oauth-demo", async (current) => {
      if (!current || current.type !== "oauth") return undefined;
      return { ...current, access: "new-access", expires: Date.now() + 60_000 };
    });
    assert.equal(refreshed?.type, "oauth");
    if (refreshed?.type === "oauth") assert.equal(refreshed.access, "new-access");
    const globalAfter = JSON.parse(await readFile(service.userSpace.globalAuthPath(), "utf-8")) as {
      "oauth-demo"?: { access?: string };
    };
    assert.equal(globalAfter["oauth-demo"]?.access, "new-access");
    await assert.rejects(readFile(service.userSpace.userAuthPath(user.userId), "utf-8"));
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
