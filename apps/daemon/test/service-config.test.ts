import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadServiceConfig, parseDaemonArgs } from "../src/config/service-config.js";
import { createChannelRegistry } from "../src/channels/channel-registry.js";

async function dataDirWithConfig(config: unknown): Promise<string> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "di-service-config-"));
  await mkdir(resolve(dataDir, "config"), { recursive: true });
  await writeFile(resolve(dataDir, "config/service.json"), JSON.stringify(config));
  return dataDir;
}

test("service config precedence is defaults, file, env, flags", async () => {
  const dataDir = await dataDirWithConfig({
    channels: { feishu: { enabled: true, groupMode: "mention", replyInThread: false } },
  });
  const config = await loadServiceConfig(
    { dataDir, feishuEnabled: false, feishuGroupMode: "open" },
    { FEISHU_ENABLED: "true", FEISHU_GROUP_MODE: "disabled", FEISHU_REPLY_IN_THREAD: "true" },
  );
  assert.equal(config.channels.feishu.enabled, false);
  assert.equal(config.channels.feishu.groupMode, "open");
  assert.equal(config.channels.feishu.replyInThread, true);
});

test("missing service file uses safe disabled defaults", async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "di-service-defaults-"));
  const config = await loadServiceConfig({ dataDir }, {});
  assert.deepEqual(config.channels.feishu, { enabled: false, groupMode: "disabled", replyInThread: true });
});

test("service config rejects unknown fields and invalid environment values", async () => {
  const dataDir = await dataDirWithConfig({ channels: { feishu: { enabled: true, token: "must-not-live-here" } } });
  await assert.rejects(loadServiceConfig({ dataDir }, {}), /未知字段: token/);
  await assert.rejects(loadServiceConfig({ dataDir: await mkdtemp(resolve(tmpdir(), "di-service-env-")) }, { FEISHU_ENABLED: "yes" }), /true 或 false/);
});

test("daemon flags and channel registry require explicit enablement and separate secrets", async () => {
  assert.deepEqual(parseDaemonArgs(["--feishu-enabled", "--feishu-group-mode", "mention", "--no-feishu-reply-in-thread"]), {
    feishuEnabled: true,
    feishuGroupMode: "mention",
    feishuReplyInThread: false,
  });
  const disabled = await loadServiceConfig({ dataDir: await mkdtemp(resolve(tmpdir(), "di-service-disabled-")) }, {});
  assert.equal(createChannelRegistry(disabled, { feishuAppId: "id", feishuAppSecret: "secret" }).length, 0);
  disabled.channels.feishu.enabled = true;
  assert.throws(() => createChannelRegistry(disabled, {}), /缺少 FEISHU_APP_ID/);
  assert.equal(createChannelRegistry(disabled, { feishuAppId: "id", feishuAppSecret: "secret" })[0]?.name, "feishu");
  disabled.channels.feishu.groupMode = "mention";
  assert.throws(() => createChannelRegistry(disabled, { feishuAppId: "id", feishuAppSecret: "secret" }), /conversation scope/);
});
