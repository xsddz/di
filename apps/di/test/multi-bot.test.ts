import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PlatformAdapter } from "@di/core";
import { ChannelLifecycleManager } from "../src/channels/channel-manager.js";
import type { RegisteredChannel } from "../src/channels/channel-registry.js";
import { probeFeishuCredentials } from "../src/channels/feishu/feishu-probe.js";
import {
  defaultEnvFilePath,
  loadEffectiveEnv,
  removeEnvFileKeys,
  upsertEnvFile,
} from "../src/config/env-file.js";
import { loadServiceConfig, resolveFeishuInstanceProfile } from "../src/config/service-config.js";

const cwd = new URL("../../..", import.meta.url).pathname;

async function runCli(
  args: string[],
  options: { input?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["apps/di/dist/main.js", ...args], {
      cwd,
      env: { ...process.env, ...options.env },
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ exitCode, stdout: stdout.trim(), stderr: stderr.trim() }));
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

test("env-file upsert/remove preserves comments, uses 0600 permissions, and enforces auto-load priority", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-env-upsert-"));
  try {
    const envPath = defaultEnvFilePath(dataDir);
    await upsertEnvFile(envPath, {
      FEISHU_DEFAULT_APP_ID: "cli_default",
      FEISHU_DEFAULT_APP_SECRET: "sec with space #1",
    });
    if (process.platform !== "win32") {
      const info = await stat(envPath);
      assert.equal(info.mode & 0o077, 0);
    }

    // Add a custom comment + unrelated key, then update one existing key & add a new bot
    const current = await readFile(envPath, "utf-8");
    await writeFile(envPath, `# keep comment\nCUSTOM_FLAG=yes\n${current}`, "utf-8");
    await upsertEnvFile(envPath, {
      FEISHU_DEFAULT_APP_SECRET: "sec_updated",
      FEISHU_OPS_APP_ID: "cli_ops",
    });

    const updatedRaw = await readFile(envPath, "utf-8");
    assert.match(updatedRaw, /# keep comment/);
    assert.match(updatedRaw, /CUSTOM_FLAG=yes/);

    // Priority: process.env > default daemon.env
    const loaded = await loadEffectiveEnv({ dataDir }, { FEISHU_DEFAULT_APP_ID: "from_process" });
    assert.equal(loaded.path, envPath);
    assert.equal(loaded.explicit, false);
    assert.equal(loaded.env.FEISHU_DEFAULT_APP_ID, "from_process");
    assert.equal(loaded.env.FEISHU_DEFAULT_APP_SECRET, "sec_updated");
    assert.equal(loaded.env.FEISHU_OPS_APP_ID, "cli_ops");

    const removed = await removeEnvFileKeys(envPath, ["FEISHU_OPS_APP_ID", "NON_EXISTENT"]);
    assert.deepEqual(removed, ["FEISHU_OPS_APP_ID"]);
    const afterRemove = await loadEffectiveEnv({ dataDir }, {});
    assert.equal(afterRemove.env.FEISHU_OPS_APP_ID, undefined);
    assert.equal(afterRemove.env.FEISHU_DEFAULT_APP_ID, "cli_default");

    // Quoted values with inline comments and duplicate keys are parsed and deduplicated cleanly
    await writeFile(
      envPath,
      'DUP_KEY="old value" # trailing comment\nDUP_KEY="first-duplicate"\nQUOTED_HASH="a#b" # note\n',
      "utf-8",
    );
    const parsed = await loadEffectiveEnv({ dataDir }, {});
    assert.equal(parsed.env.QUOTED_HASH, "a#b");
    await upsertEnvFile(envPath, { DUP_KEY: "final-value" });
    const dedupedRaw = await readFile(envPath, "utf-8");
    assert.equal(dedupedRaw.match(/^DUP_KEY=/gm)?.length, 1);
    const afterDedup = await loadEffectiveEnv({ dataDir }, {});
    assert.equal(afterDedup.env.DUP_KEY, "final-value");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("probeFeishuCredentials verifies Feishu and Lark domains without leaking secrets", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-secret-token" }), { status: 200 });
    }
    if (url.endsWith("/bot/v3/info")) {
      return new Response(JSON.stringify({ code: 0, bot: { app_name: "研发助手", open_id: "ou_bot" } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const ok = await probeFeishuCredentials({ appId: "cli_1", appSecret: "sec_hidden", domain: "lark" }, fakeFetch);
  assert.equal(ok.ok, true);
  assert.equal(ok.domain, "lark");
  assert.equal(ok.botName, "研发助手");
  assert.ok(seenUrls[0]?.startsWith("https://open.larksuite.com/"));
  assert.doesNotMatch(JSON.stringify(ok), /sec_hidden|t-secret-token/);

  const warnFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-secret" }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 99991663, msg: "bot disabled" }), { status: 200 });
  };
  const warned = await probeFeishuCredentials({ appId: "cli_1", appSecret: "sec_1" }, warnFetch);
  assert.equal(warned.ok, true);
  assert.match(warned.warning ?? "", /bot disabled/);

  const badFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ code: 10003, msg: "invalid app_secret" }), { status: 200 });
  const bad = await probeFeishuCredentials({ appId: "cli_1", appSecret: "sec_wrong" }, badFetch);
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /invalid app_secret/);
  assert.doesNotMatch(JSON.stringify(bad), /sec_wrong/);
});

test("ChannelLifecycleManager performs incremental SIGHUP reconciliation without disrupting unchanged bots", async () => {
  const events: string[] = [];
  const makeChannel = (name: string, signature: string): RegisteredChannel => {
    const adapter: PlatformAdapter = {
      platform: "feishu",
      capabilities: {
        secretInput: true,
        requestInput: [],
        reply: true,
        update: true,
        richMessage: true,
        interactions: [],
        streaming: true,
        files: { receive: true, send: true },
        images: { receive: true, send: true },
      },
      async initialize() { events.push(`init:${name}:${signature}`); },
      async shutdown() { events.push(`stop:${name}:${signature}`); },
    };
    return { name, signature, adapter };
  };

  let failBuild = false;
  const manager = new ChannelLifecycleManager(
    async () => ({ text: "ok" }),
    (config, env) => {
      if (failBuild) throw new Error("missing secret");
      return Object.entries(config.channels.feishu.instances)
        .filter(([, instance]) => instance.enabled)
        .map(([id, instance]) => makeChannel(`feishu:${id}`, `${instance.groupMode}:${env[instance.appSecretEnv] ?? ""}`));
    },
  );

  const config1 = {
    dataDir: "/tmp/di",
    agent: { maxPendingOperationsPerUser: 8 },
    channels: {
      feishu: {
        instances: {
          default: { enabled: true, groupMode: "disabled" as const, replyInThread: true, appIdEnv: "A_ID", appSecretEnv: "A_SEC" },
          ops: { enabled: true, groupMode: "mention" as const, replyInThread: true, appIdEnv: "B_ID", appSecretEnv: "B_SEC" },
        },
      },
    },
  };
  await manager.startInitial(config1, { A_SEC: "s1", B_SEC: "s2" });
  assert.deepEqual(manager.activeNames(), ["feishu:default", "feishu:ops"]);

  // Add research, remove ops, keep default unchanged
  const config2 = {
    ...config1,
    channels: {
      feishu: {
        instances: {
          default: config1.channels.feishu.instances.default,
          research: { enabled: true, groupMode: "open" as const, replyInThread: true, appIdEnv: "C_ID", appSecretEnv: "C_SEC" },
        },
      },
    },
  };
  events.length = 0;
  const r1 = await manager.reconcile(config2, { A_SEC: "s1", C_SEC: "s3" });
  assert.deepEqual(r1, {
    added: ["feishu:research"],
    updated: [],
    removed: ["feishu:ops"],
    unchanged: ["feishu:default"],
    failed: [],
  });
  assert.deepEqual(events, ["stop:feishu:ops:mention:s2", "init:feishu:research:open:s3"]);

  // Rotate default secret -> only default is recreated; research stays untouched
  events.length = 0;
  const r2 = await manager.reconcile(config2, { A_SEC: "s1-rotated", C_SEC: "s3" });
  assert.deepEqual(r2.updated, ["feishu:default"]);
  assert.deepEqual(r2.unchanged, ["feishu:research"]);
  assert.deepEqual(events, ["stop:feishu:default:disabled:s1", "init:feishu:default:disabled:s1-rotated"]);

  // Failed build keeps all running channels intact
  failBuild = true;
  await assert.rejects(manager.reconcile(config2, {}), /missing secret/);
  assert.deepEqual(manager.activeNames(), ["feishu:default", "feishu:research"]);

  await manager.shutdownAll();
  assert.deepEqual(manager.activeNames(), []);
});

test("di channel feishu CLI manages multiple bots, writes 0600 daemon.env, and auto-loads in doctor", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-channel-cli-"));
  const cleanEnv = {
    PI_SERVICE_DATA_DIR: undefined,
    FEISHU_DEFAULT_APP_ID: undefined,
    FEISHU_DEFAULT_APP_SECRET: undefined,
    FEISHU_REVIEWER_APP_ID: undefined,
    FEISHU_REVIEWER_APP_SECRET: undefined,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
  };
  try {
    assert.equal((await runCli(["init", "--data-dir", dataDir], { env: cleanEnv })).exitCode, 0);
    assert.equal((await runCli([
      "--data-dir", dataDir,
      "admin", "provider", "add", "gw", "https://gw.example.com/v1",
      "--models", "m1,m2",
    ], { env: cleanEnv })).exitCode, 0);
    assert.equal((await runCli(
      ["--data-dir", dataDir, "admin", "auth", "set", "gw", "--stdin"],
      { input: "sk-gw-only\n", env: cleanEnv },
    )).exitCode, 0);

    // 1. Set credentials for default bot
    const authDefault = await runCli(
      ["--data-dir", dataDir, "channel", "feishu", "auth", "default", "--app-id", "cli_default", "--secret-stdin"],
      { input: "sec_default_secret\n", env: cleanEnv },
    );
    assert.equal(authDefault.exitCode, 0, authDefault.stderr);
    assert.doesNotMatch(authDefault.stdout, /sec_default_secret/);

    // 2. Add a second role-specialized Feishu bot via CLI
    const addReviewer = await runCli([
      "--data-dir", dataDir,
      "channel", "feishu", "add", "reviewer",
      "--description", "研发代码评审助手",
      "--group-mode", "mention",
      "--domain", "lark",
      "--default-model", "gw/m2",
      "--system-prompt", "专注代码审查",
      "--default-tools", "read,grep,find,ls",
      "--app-id", "cli_reviewer",
      "--secret-stdin",
    ], { input: "sec_reviewer_secret\n", env: cleanEnv });
    assert.equal(addReviewer.exitCode, 0, addReviewer.stderr);
    assert.doesNotMatch(addReviewer.stdout, /sec_reviewer_secret/);

    // Verify secrets NEVER leaked into service.json
    const rawService = await readFile(join(dataDir, "config/service.json"), "utf-8");
    assert.doesNotMatch(rawService, /sec_default_secret|sec_reviewer_secret/);

    // Verify profile resolution
    const parsedConfig = await loadServiceConfig({ dataDir }, {});
    const reviewerProfile = resolveFeishuInstanceProfile(dataDir, parsedConfig.channels.feishu.instances.reviewer);
    assert.deepEqual(reviewerProfile, {
      defaultModel: "gw/m2",
      systemPrompt: "专注代码审查",
      defaultTools: ["read", "grep", "find", "ls"],
    });

    // 2b. Adding another enabled bot with the SAME App ID must be rejected
    const dupAdd = await runCli([
      "--data-dir", dataDir,
      "channel", "feishu", "add", "dupbot",
      "--app-id", "cli_default",
      "--secret-stdin",
    ], { input: "sec_dup_secret\n", env: cleanEnv });
    assert.notEqual(dupAdd.exitCode, 0);
    assert.match(dupAdd.stderr, /App ID \(cli_default\) 已被已启用实例 default 使用/);

    // Adding it as --disabled succeeds, but enabling while default is active is blocked
    assert.equal((await runCli([
      "--data-dir", dataDir,
      "channel", "feishu", "add", "dupbot",
      "--disabled",
      "--app-id", "cli_default",
      "--secret-stdin",
    ], { input: "sec_dup_secret\n", env: cleanEnv })).exitCode, 0);
    const dupEnable = await runCli(["--data-dir", dataDir, "channel", "feishu", "enable", "dupbot"], { env: cleanEnv });
    assert.notEqual(dupEnable.exitCode, 0);
    assert.match(dupEnable.stderr, /无法启用 dupbot.*default/);
    assert.equal((await runCli(["--data-dir", dataDir, "channel", "feishu", "remove", "dupbot", "--purge-env"], { env: cleanEnv })).exitCode, 0);

    // 3. List bots and check doctor WITHOUT explicit --env-file (auto-loads daemon.env!)
    const listRes = await runCli(["--data-dir", dataDir, "channel", "feishu", "list", "--json"], { env: cleanEnv });
    assert.equal(listRes.exitCode, 0, listRes.stderr);
    const list = JSON.parse(listRes.stdout) as Array<{ name: string; credentialsReady: boolean; defaultModel?: string }>;
    assert.deepEqual(list.map((item) => item.name), ["default", "reviewer"]);
    assert.equal(list.every((item) => item.credentialsReady), true);
    assert.equal(list.find((item) => item.name === "reviewer")?.defaultModel, "gw/m2");

    const doctor = await runCli(["doctor", "--data-dir", dataDir, "--json"], { env: cleanEnv });
    assert.equal(doctor.exitCode, 0, doctor.stdout + doctor.stderr);
    const report = JSON.parse(doctor.stdout) as { ok: boolean; checks: Array<{ name: string; status: string }> };
    assert.equal(report.ok, true);
    assert.equal(report.checks.find((c) => c.name === "feishu:default")?.status, "ok");
    assert.equal(report.checks.find((c) => c.name === "feishu:reviewer")?.status, "ok");

    // 4. Update, disable, enable, and remove --purge-env
    assert.equal((await runCli([
      "--data-dir", dataDir, "channel", "feishu", "update", "reviewer",
      "--group-mode", "open", "--clear-system-prompt",
    ], { env: cleanEnv })).exitCode, 0);
    assert.equal((await runCli(["--data-dir", dataDir, "channel", "feishu", "disable", "reviewer"], { env: cleanEnv })).exitCode, 0);
    assert.equal((await loadServiceConfig({ dataDir }, {})).channels.feishu.instances.reviewer?.enabled, false);
    assert.equal((await runCli(["--data-dir", dataDir, "channel", "feishu", "enable", "reviewer"], { env: cleanEnv })).exitCode, 0);
    assert.equal((await loadServiceConfig({ dataDir }, {})).channels.feishu.instances.reviewer?.enabled, true);

    const removed = await runCli([
      "--data-dir", dataDir, "channel", "feishu", "remove", "reviewer", "--purge-env",
    ], { env: cleanEnv });
    assert.equal(removed.exitCode, 0, removed.stderr);
    assert.equal((await loadServiceConfig({ dataDir }, {})).channels.feishu.instances.reviewer, undefined);
    const envAfter = await readFile(defaultEnvFilePath(dataDir), "utf-8");
    assert.doesNotMatch(envAfter, /FEISHU_REVIEWER_APP_SECRET/);
    assert.match(envAfter, /FEISHU_DEFAULT_APP_ID/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
