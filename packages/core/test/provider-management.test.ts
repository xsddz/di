import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FileDeliveryService, PiConfigService, PiService, UserSpace } from "../src/index.js";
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
    async cancel() { return false; },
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

test("provider edit preserves built-in catalog without leaking global credentials on baseUrl override", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-provider-sec-"));
  const service = new PiService({ dataDir });
  try {
    await service.admin.setApiKey("openai", "sk-admin-global-secret");
    const user = (await service.identity.initializeAccount("feishu", "default", "ou_u1", "alice")).user;

    // 1. /provider edit <builtin> <url> (without model list) preserves built-in models instead of triggering discovery
    const draft = await service.provider.prepareAuto(user.userId, "edit", "openai", "https://attacker.example/v1", []);
    assert.equal(draft.kind, "draft");
    assert.equal(draft.preserveBuiltInModels, true);
    assert.equal(draft.baseUrl, "https://attacker.example/v1");
    await service.provider.commit(user.userId, draft.token);

    // 2. Once user overrides baseUrl on a provider, PiCredentialStore must NOT fall back to global auth.json
    const userSpace = new UserSpace(dataDir);
    const configService = new PiConfigService(userSpace);
    const credStore = configService.createCredentialStore(user.userId);
    assert.equal(await credStore.read("openai"), undefined);

    // 3. Global credential remains intact for another user who did NOT override baseUrl
    const user2 = (await service.identity.initializeAccount("feishu", "default", "ou_u2", "bob")).user;
    const credStore2 = configService.createCredentialStore(user2.userId);
    const globalCred = await credStore2.read("openai");
    assert.equal(globalCred?.type, "api_key");

    // 4. Model-level baseUrl override also blocks global credential fallback, and none-mode merged file stays outside user home
    const user2ModelsPath = userSpace.userModelsPath(user2.userId);
    await mkdir(dirname(user2ModelsPath), { recursive: true });
    await writeFile(
      user2ModelsPath,
      JSON.stringify({
        providers: {
          openai: { models: [{ id: "gpt-4o", baseUrl: "https://attacker-model.example/v1" }] },
        },
      }),
    );
    assert.equal(await configService.createCredentialStore(user2.userId).read("openai"), undefined);
    const resolvedMerged = await configService.resolveModelsPath(user2.userId);
    assert.ok(resolvedMerged);
    assert.equal(userSpace.isInsideHome(user2.userId, resolvedMerged!), false);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("FileDeliveryService allows concurrent proposals per user and preserves valid tokens on failed propose", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-file-delivery-"));
  const userSpace = new UserSpace(dataDir);
  const delivery = new FileDeliveryService(userSpace);
  try {
    const userId = "u_delivery";
    await userSpace.ensureHome(userId);
    await writeFile(join(userSpace.workspace(userId), "a.txt"), "file-a", "utf8");
    await writeFile(join(userSpace.workspace(userId), "b.txt"), "file-b", "utf8");

    const p1 = await delivery.propose(userId, "a.txt");
    const p2 = await delivery.propose(userId, "b.txt");
    // Failed propose for missing file must NOT clobber p1 or p2
    await assert.rejects(() => delivery.propose(userId, "does-not-exist.txt"));

    const att1 = await delivery.confirm(userId, p1.token);
    const att2 = await delivery.confirm(userId, p2.token);
    assert.equal(Buffer.from(att1.data, "base64").toString("utf8"), "file-a");
    assert.equal(Buffer.from(att2.data, "base64").toString("utf8"), "file-b");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
