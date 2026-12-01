import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadServiceConfig } from "../src/config/service-config.js";
import { loadEnvFile, parseEnvFile } from "../src/config/env-file.js";
import { createChannelRegistry } from "../src/channels/channel-registry.js";

async function dataDirWithConfig(config: unknown): Promise<string> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "di-service-config-"));
  await mkdir(resolve(dataDir, "config"), { recursive: true });
  await writeFile(resolve(dataDir, "config/service.json"), JSON.stringify(config));
  return dataDir;
}

test("service config precedence applies to shared daemon settings", async () => {
  const dataDir = await dataDirWithConfig({ agent: { maxPendingOperationsPerUser: 4 } });
  const config = await loadServiceConfig(
    { dataDir, maxPendingOperationsPerUser: 7 },
    { PI_MAX_PENDING_OPERATIONS_PER_USER: "6" },
  );
  assert.equal(config.agent.maxPendingOperationsPerUser, 7);
});

test("missing service file has no remote channel instances", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "di-service-defaults-"));
  const config = await loadServiceConfig({ dataDir }, {});
  assert.equal(config.agent.maxPendingOperationsPerUser, 8);
  assert.deepEqual(config.channels.feishu.instances, {});
});

test("a configured default Feishu instance is an ordinary named instance", async () => {
  const dataDir = await dataDirWithConfig({
    channels: { feishu: { instances: { default: { enabled: true } } } },
  });
  const config = await loadServiceConfig({ dataDir }, {});
  assert.deepEqual(config.channels.feishu.instances.default, {
    enabled: true,
    groupMode: "disabled",
    replyInThread: true,
    appIdEnv: "FEISHU_DEFAULT_APP_ID",
    appSecretEnv: "FEISHU_DEFAULT_APP_SECRET",
  });
  assert.throws(() => createChannelRegistry(config, {}), /FEISHU_DEFAULT_APP_ID/);
  assert.deepEqual(
    createChannelRegistry(config, {
      FEISHU_DEFAULT_APP_ID: "default-id",
      FEISHU_DEFAULT_APP_SECRET: "default-secret",
    }).map((item) => item.name),
    ["feishu:default"],
  );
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

test("service config rejects legacy Feishu shape, unknown fields and invalid values", async () => {
  await assert.rejects(
    loadServiceConfig({ dataDir: await dataDirWithConfig({ channels: { feishu: { enabled: true } } }) }, {}),
    /未知字段: enabled/,
  );
  const dataDir = await dataDirWithConfig({ channels: { feishu: { instances: { finance: { enabled: true, token: "must-not-live-here" } } } } });
  await assert.rejects(loadServiceConfig({ dataDir }, {}), /未知字段: token/);
  await assert.rejects(loadServiceConfig({ dataDir: await dataDirWithConfig({ channels: { feishu: { instances: { "Bad Name": {} } } } }) }, {}), /实例名称无效/);
  await assert.rejects(loadServiceConfig({ dataDir: await mkdtemp(resolve(tmpdir(), "di-service-limit-")) }, { PI_MAX_PENDING_OPERATIONS_PER_USER: "0" }), /1 到 100/);
});

test("channel registry requires explicit instance enablement and instance secrets", async () => {
  const config = await loadServiceConfig({ dataDir: await dataDirWithConfig({
    channels: { feishu: { instances: { finance: { enabled: false }, research: { enabled: true } } } },
  }) }, {});
  assert.throws(() => createChannelRegistry(config, {}), /实例 research.*FEISHU_RESEARCH_APP_ID/);
  const registry = createChannelRegistry(config, {
    FEISHU_RESEARCH_APP_ID: "id",
    FEISHU_RESEARCH_APP_SECRET: "secret",
  });
  assert.deepEqual(registry.map((item) => item.name), ["feishu:research"]);
});

test("service config validates optional Feishu domain and env-file loader preserves explicit process env", async () => {
  const dataDir = await dataDirWithConfig({
    channels: { feishu: { instances: { intl: { enabled: true, domain: "lark" } } } },
  });
  const config = await loadServiceConfig({ dataDir }, {});
  assert.equal(config.channels.feishu.instances.intl?.domain, "lark");

  await assert.rejects(
    loadServiceConfig({ dataDir: await dataDirWithConfig({ channels: { feishu: { instances: { bad: { domain: "other" } } } } }) }, {}),
    /domain 无效/,
  );

  const parsed = parseEnvFile([
    "# comment",
    "export FEISHU_DEFAULT_APP_ID='cli_123'",
    'FEISHU_DEFAULT_APP_SECRET="sec_456"',
    "PLAIN=hello # trailing comment",
  ].join("\n"));
  assert.deepEqual(parsed, {
    FEISHU_DEFAULT_APP_ID: "cli_123",
    FEISHU_DEFAULT_APP_SECRET: "sec_456",
    PLAIN: "hello",
  });

  const envPath = resolve(dataDir, "config/daemon.env");
  await writeFile(envPath, "FEISHU_DEFAULT_APP_ID=from_file\nFEISHU_DEFAULT_APP_SECRET=sec_file\n");
  const loaded = await loadEnvFile(envPath, { FEISHU_DEFAULT_APP_ID: "from_process" });
  assert.equal(loaded.env.FEISHU_DEFAULT_APP_ID, "from_process");
  assert.equal(loaded.env.FEISHU_DEFAULT_APP_SECRET, "sec_file");
  assert.deepEqual(loaded.loadedKeys, ["FEISHU_DEFAULT_APP_SECRET"]);
});
