import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  findDuplicateFeishuAppIds,
  findFeishuInstancesByAppId,
  loadServiceConfig,
} from "../src/config/service-config.js";
import { loadEnvFile, parseEnvFile } from "../src/config/env-file.js";
import { createChannelRegistry } from "../src/channels/channel-registry.js";
import { runDoctor } from "../src/commands/doctor.js";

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

test("channel registry rejects multiple enabled Feishu instances sharing the same App ID", async () => {
  const config = await loadServiceConfig({
    dataDir: await dataDirWithConfig({
      channels: {
        feishu: {
          instances: {
            abc: { enabled: true },
            bot2: { enabled: true },
            dormant: { enabled: false },
          },
        },
      },
    }),
  }, {});
  const env = {
    FEISHU_ABC_APP_ID: "cli_same",
    FEISHU_ABC_APP_SECRET: "sec_1",
    FEISHU_BOT2_APP_ID: "cli_same",
    FEISHU_BOT2_APP_SECRET: "sec_2",
    FEISHU_DORMANT_APP_ID: "cli_same",
    FEISHU_DORMANT_APP_SECRET: "sec_3",
  };
  assert.deepEqual(findDuplicateFeishuAppIds(config.channels.feishu.instances, env), [
    { domain: "feishu", appId: "cli_same", instanceIds: ["abc", "bot2"] },
  ]);
  assert.deepEqual(
    findFeishuInstancesByAppId(config.channels.feishu.instances, "cli_same", env, { excludeInstanceId: "bot2" }),
    ["abc"],
  );
  assert.throws(() => createChannelRegistry(config, env), /App ID \(cli_same\).*abc.*bot2/);

  const savedEnv = {
    FEISHU_ABC_APP_ID: process.env.FEISHU_ABC_APP_ID,
    FEISHU_ABC_APP_SECRET: process.env.FEISHU_ABC_APP_SECRET,
    FEISHU_BOT2_APP_ID: process.env.FEISHU_BOT2_APP_ID,
    FEISHU_BOT2_APP_SECRET: process.env.FEISHU_BOT2_APP_SECRET,
  };
  Object.assign(process.env, {
    FEISHU_ABC_APP_ID: "cli_same",
    FEISHU_ABC_APP_SECRET: "sec_1",
    FEISHU_BOT2_APP_ID: "cli_same",
    FEISHU_BOT2_APP_SECRET: "sec_2",
  });
  try {
    const report = await runDoctor({ dataDir: config.dataDir });
    assert.equal(report.ok, false);
    const dupCheck = report.checks.find((check) => check.name === "feishu-duplicate-app-id");
    assert.equal(dupCheck?.status, "error");
    assert.match(dupCheck?.detail ?? "", /cli_same.*abc.*bot2/);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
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

  // Colliding default Feishu env var prefixes (my-bot vs my_bot) must be rejected even when explicitly materialized
  await assert.rejects(
    loadServiceConfig({
      dataDir: await dataDirWithConfig({
        channels: {
          feishu: {
            instances: {
              "my-bot": {
                enabled: true,
                appIdEnv: "FEISHU_MY_BOT_APP_ID",
                appSecretEnv: "FEISHU_MY_BOT_APP_SECRET",
              },
              my_bot: {
                enabled: true,
                appIdEnv: "FEISHU_MY_BOT_APP_ID",
                appSecretEnv: "FEISHU_MY_BOT_APP_SECRET",
              },
            },
          },
        },
      }),
    }, {}),
    /默认环境变量名冲突/,
  );
});
