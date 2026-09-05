import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadServiceConfig } from "../src/config/service-config.js";
import { createChannelRegistry } from "../src/channels/channel-registry.js";

async function dataDirWithConfig(config: unknown): Promise<string> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "di-service-config-"));
  await mkdir(resolve(dataDir, "config"), { recursive: true });
  await writeFile(resolve(dataDir, "config/service.json"), JSON.stringify(config));
  return dataDir;
}

test("legacy single Feishu config keeps defaults, env and flags precedence", async () => {
  const dataDir = await dataDirWithConfig({
    agent: { maxPendingOperationsPerUser: 4 },
    channels: { feishu: { enabled: true, groupMode: "mention", replyInThread: false } },
  });
  const config = await loadServiceConfig(
    { dataDir, feishuEnabled: false, feishuGroupMode: "open", maxPendingOperationsPerUser: 7 },
    { FEISHU_ENABLED: "true", FEISHU_GROUP_MODE: "disabled", FEISHU_REPLY_IN_THREAD: "true", PI_MAX_PENDING_OPERATIONS_PER_USER: "6" },
  );
  assert.equal(config.agent.maxPendingOperationsPerUser, 7);
  assert.deepEqual(config.channels.feishu.instances.default, {
    enabled: false,
    groupMode: "open",
    replyInThread: true,
    appIdEnv: "FEISHU_APP_ID",
    appSecretEnv: "FEISHU_APP_SECRET",
  });
});

test("missing service file uses a safely disabled default Feishu instance", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "di-service-defaults-"));
  const config = await loadServiceConfig({ dataDir }, {});
  assert.equal(config.agent.maxPendingOperationsPerUser, 8);
  assert.deepEqual(config.channels.feishu.instances.default, {
    enabled: false,
    groupMode: "disabled",
    replyInThread: true,
    appIdEnv: "FEISHU_APP_ID",
    appSecretEnv: "FEISHU_APP_SECRET",
  });
});

test("multiple Feishu instances use named policies and secret environment references", async () => {
  const dataDir = await dataDirWithConfig({
    channels: {
      feishu: {
        instances: {
          finance: { enabled: true, groupMode: "mention" },
          research: { enabled: true, groupMode: "open", replyInThread: false, appIdEnv: "CUSTOM_RESEARCH_ID", appSecretEnv: "CUSTOM_RESEARCH_SECRET" },
        },
      },
    },
  });
  const config = await loadServiceConfig({ dataDir }, {});
  assert.deepEqual(Object.keys(config.channels.feishu.instances).sort(), ["finance", "research"]);
  assert.equal(config.channels.feishu.instances.finance?.appIdEnv, "FEISHU_FINANCE_APP_ID");
  assert.equal(config.channels.feishu.instances.finance?.appSecretEnv, "FEISHU_FINANCE_APP_SECRET");
  assert.equal(config.channels.feishu.instances.research?.replyInThread, false);
  const registry = createChannelRegistry(config, {
    FEISHU_FINANCE_APP_ID: "finance-id",
    FEISHU_FINANCE_APP_SECRET: "finance-secret",
    CUSTOM_RESEARCH_ID: "research-id",
    CUSTOM_RESEARCH_SECRET: "research-secret",
  });
  assert.deepEqual(registry.map((item) => item.name), ["feishu:finance", "feishu:research"]);
});

test("service config rejects unknown fields and invalid values", async () => {
  const dataDir = await dataDirWithConfig({ channels: { feishu: { instances: { finance: { enabled: true, token: "must-not-live-here" } } } } });
  await assert.rejects(loadServiceConfig({ dataDir }, {}), /未知字段: token/);
  await assert.rejects(loadServiceConfig({ dataDir: await dataDirWithConfig({ channels: { feishu: { instances: { "Bad Name": {} } } } }) }, {}), /实例名称无效/);
  await assert.rejects(loadServiceConfig({ dataDir: await mkdtemp(resolve(tmpdir(), "di-service-env-")) }, { FEISHU_ENABLED: "yes" }), /true 或 false/);
  await assert.rejects(loadServiceConfig({ dataDir: await mkdtemp(resolve(tmpdir(), "di-service-limit-")) }, { PI_MAX_PENDING_OPERATIONS_PER_USER: "0" }), /1 到 100/);
});

test("channel registry requires explicit enablement and each instance's secrets", async () => {
  const disabled = await loadServiceConfig({ dataDir: await mkdtemp(resolve(tmpdir(), "di-service-disabled-")) }, {});
  assert.equal(createChannelRegistry(disabled, { FEISHU_APP_ID: "id", FEISHU_APP_SECRET: "secret" }).length, 0);
  disabled.channels.feishu.instances.default!.enabled = true;
  assert.throws(() => createChannelRegistry(disabled, {}), /实例 default.*FEISHU_APP_ID/);
  assert.equal(createChannelRegistry(disabled, { FEISHU_APP_ID: "id", FEISHU_APP_SECRET: "secret" })[0]?.name, "feishu:default");
});
