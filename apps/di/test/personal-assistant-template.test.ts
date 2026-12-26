import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PiService } from "@di/core";
import { loadServiceConfig } from "../src/config/service-config.js";
import {
  materializeTemplatePreset,
  PERSONAL_ASSISTANT_PRESET,
  PERSONAL_ASSISTANT_TEMPLATE_FILES,
} from "../src/templates/personal-assistant.js";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_ENTRY = resolve(APP_ROOT, "dist/main.js");

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: APP_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolvePromise({ exitCode: code ?? 1, stdout, stderr }));
  });
}

async function startCapturingMockOpenAI() {
  let requests = 0;
  const systemPrompts: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    requests += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const systemText = (body.messages ?? [])
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    systemPrompts.push(systemText);

    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const send = (payload: unknown) => response.write(`data: ${JSON.stringify(payload)}\n\n`);
    send({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
    send({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, delta: { content: `ok-${requests}` }, finish_reason: null }],
    });
    send({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
    response.write("data: [DONE]\n\n");
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    systemPrompts,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

test("personal-assistant preset materializes safely without overwrite, injects SOUL/USER/MEMORY live in pi, and picks up edits without /reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-personal-assistant-"));
  const dataDir = join(root, "data");
  const mock = await startCapturingMockOpenAI();
  let templateDirForWithTpl: string | undefined;
  const service = new PiService({
    dataDir,
    resolveInstanceProfile: (_platform, instanceId) =>
      instanceId === "with-tpl" && templateDirForWithTpl
        ? { templateDir: templateDirForWithTpl }
        : undefined,
  });

  try {
    // 1. Materialize preset to {dataDir}/config/templates/personal-assistant and verify non-overwrite protection
    const first = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET);
    templateDirForWithTpl = first.absoluteDir;
    assert.equal(first.relativeDir, "templates/personal-assistant");
    assert.equal(first.created.length, Object.keys(PERSONAL_ASSISTANT_TEMPLATE_FILES).length);
    assert.equal(first.skipped.length, 0);
    assert.match(await readFile(join(first.absoluteDir, "SOUL.md"), "utf8"), /身份与定位/);
    assert.match(await readFile(join(first.absoluteDir, "prompts/soul.md"), "utf8"), /起什么名字/);

    const customSoulPath = join(first.absoluteDir, "SOUL.md");
    await writeFile(customSoulPath, "# Custom Admin Soul\n- 称呼规则：简明直接\n", "utf8");
    const second = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET);
    assert.equal(second.created.length, 0);
    assert.equal(second.skipped.length, Object.keys(PERSONAL_ASSISTANT_TEMPLATE_FILES).length);
    assert.match(await readFile(customSoulPath, "utf8"), /Custom Admin Soul/);
    if (process.platform !== "win32") {
      assert.equal((await stat(customSoulPath)).mode & 0o777, 0o600);
    }

    // 2. Configure mock provider & user, seed profile with BOTH systemPrompt (APPEND_SYSTEM.md) and templateDir
    await service.config.setGlobalCustomProvider({
      id: "mock",
      protocol: "openai-completions",
      baseUrl: mock.baseUrl,
      models: [{ id: "mock-model" }],
    });
    await service.config.setGlobalApiKey("mock", "sk-mock");
    await service.config.setGlobalDefaultModel("mock/mock-model");

    const { user } = await service.identity.resolveIdentityOrCreate("feishu", "jws", "ou_alice", "Alice");
    await service.userSpace.ensureHome(user.userId);
    await service.userSpace.applyInstanceProfile(user.userId, {
      systemPrompt: "BOT_LEVEL_ROLE_PROMPT_MARKER",
      templateDir: first.absoluteDir,
    });

    const agentDir = service.userSpace.agentDir(user.userId);
    // APPEND_SYSTEM.md stays managed for bot role; SOUL/USER/MEMORY stay cleanly separate
    assert.match(await readFile(join(agentDir, "APPEND_SYSTEM.md"), "utf8"), /BOT_LEVEL_ROLE_PROMPT_MARKER/);
    assert.match(await readFile(join(agentDir, "SOUL.md"), "utf8"), /Custom Admin Soul/);
    assert.match(await readFile(join(agentDir, "AGENTS.md"), "utf8"), /严禁/);

    // 3. Open real pi 1.10.0 runtime: verify /soul, /remember, and /skill:memory-curate are discovered
    const runtime = await service.chat.openUserRuntime({
      userId: user.userId,
      workspaceDir: service.userSpace.workspace(user.userId),
      agentDir,
      conversationScope: { kind: "direct", id: "jws\0chat-1" },
    });
    const resourceCmds = await runtime.listResourceCommands();
    const names = new Set(resourceCmds.map((c) => c.name));
    assert.ok(names.has("soul"), `expected /soul prompt command, got: ${[...names].join(", ")}`);
    assert.ok(names.has("remember"), `expected /remember prompt command, got: ${[...names].join(", ")}`);
    assert.ok(names.has("skill:memory-curate"), `expected /skill:memory-curate, got: ${[...names].join(", ")}`);
    assert.ok(names.has("skill:di-guide"), `expected built-in /skill:di-guide, got: ${[...names].join(", ")}`);

    // Built-in di-guide skill is materialized inside user home cache (not ~/.pi/agent/skills/)
    const cachedGuidePath = join(service.userSpace.home(user.userId), ".cache/di/skills/di-guide/SKILL.md");
    assert.match(await readFile(cachedGuidePath, "utf8"), /DI 助手使用与定制指南/);

    // 4. Turn 1: extensions/soul-memory.js injects SOUL.md + USER.md + MEMORY.md live alongside AGENTS.md, APPEND_SYSTEM.md, and built-in di-guide skill index
    await writeFile(join(agentDir, "USER.md"), "# User Profile\n- 称呼：老丁\n", "utf8");
    await writeFile(join(agentDir, "MEMORY.md"), "# Memory\n- 首选语言：TypeScript\n", "utf8");
    const turn1 = await runtime.chat("你好");
    assert.equal(turn1.text, "ok-1");
    assert.equal(mock.systemPrompts.length, 1);
    assert.match(mock.systemPrompts[0]!, /BOT_LEVEL_ROLE_PROMPT_MARKER/);
    assert.match(mock.systemPrompts[0]!, /Custom Admin Soul/);
    assert.match(mock.systemPrompts[0]!, /称呼：老丁/);
    assert.match(mock.systemPrompts[0]!, /首选语言：TypeScript/);
    assert.match(mock.systemPrompts[0]!, /di-guide/);

    // 5. Turn 2: editing MEMORY.md takes effect IMMEDIATELY on the next turn without /reload
    await writeFile(join(agentDir, "MEMORY.md"), "# Memory\n- 首选语言：TypeScript\n- 生产主机：di-server\n", "utf8");
    const turn2 = await runtime.chat("记住我的主机了吗");
    assert.equal(turn2.text, "ok-2");
    assert.equal(mock.systemPrompts.length, 2);
    assert.match(mock.systemPrompts[1]!, /生产主机：di-server/);

    // 6. Editing AGENTS.md triggers automatic cache refresh in PiAgentBackend without manual /reload
    await writeFile(join(agentDir, "AGENTS.md"), "# Updated Agents\n- AGENTS_HOT_REFRESH_TOKEN\n", "utf8");
    const turn3 = await runtime.chat("确认新规范");
    assert.equal(turn3.text, "ok-3");
    assert.equal(mock.systemPrompts.length, 3);
    assert.match(mock.systemPrompts[2]!, /AGENTS_HOT_REFRESH_TOKEN/);

    // 7. User-defined ~/.pi/agent/skills/di-guide/SKILL.md cleanly overrides built-in guide on reload
    await mkdir(join(agentDir, "skills/di-guide"), { recursive: true });
    await writeFile(
      join(agentDir, "skills/di-guide/SKILL.md"),
      "---\nname: di-guide\ndescription: USER_CUSTOM_DI_GUIDE_DESC\n---\nCustom body\n",
      "utf8",
    );
    await runtime.reload();
    const afterOverride = await runtime.listResourceCommands();
    const guideCmd = afterOverride.find((c) => c.name === "skill:di-guide");
    assert.equal(guideCmd?.description, "USER_CUSTOM_DI_GUIDE_DESC");

    // 8. /init dynamically mentions /soul only when the bot has /soul seeded, and /help surfaces natural-language hint
    const initWithTemplate = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "with-tpl",
      platformUserId: "ou_with_tpl",
      displayName: "WithTpl",
      text: "/init withtpl",
    });
    assert.equal(initWithTemplate.title, "初始化完成");
    assert.match(initWithTemplate.text, /---/);
    assert.match(initWithTemplate.text, /\/soul/);
    assert.match(initWithTemplate.text, /直接问我即可/);

    const initPlain = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "plain-bot",
      platformUserId: "ou_plain",
      displayName: "Plain",
      text: "/init plainuser",
    });
    assert.equal(initPlain.title, "初始化完成");
    assert.match(initPlain.text, /---/);
    assert.doesNotMatch(initPlain.text, /\/soul/);
    assert.match(initPlain.text, /直接问我即可/);

    const helpPlain = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "plain-bot",
      platformUserId: "ou_plain",
      displayName: "Plain",
      text: "/help",
    });
    assert.equal(helpPlain.title, "全部命令");
    assert.match(helpPlain.text, /\/skill:di-guide` DI 助手使用与定制指南（命令、人格与记忆）/);
    assert.doesNotMatch(helpPlain.text, /先读取本指南/);
    assert.match(helpPlain.text, /\n---\n\n不清楚怎么操作/);
  } finally {
    await service.shutdown();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("di channel feishu add/update supports --preset personal-assistant and rejects conflicting template flags", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-channel-preset-"));
  const dataDir = join(root, "data");
  const cliEnv: NodeJS.ProcessEnv = {
    DI_CONFIG_DIR: join(root, "cli-cfg"),
    DI_NO_SYSTEM_CLI_CONFIG: "1",
    PI_SERVICE_DATA_DIR: undefined,
  };

  try {
    // 1. Add bot with --preset personal-assistant
    const addRes = await runCli(
      ["channel", "feishu", "add", "assistant", "--skip-auth", "--preset", "personal-assistant", "--data-dir", dataDir],
      cliEnv,
    );
    assert.equal(addRes.exitCode, 0, addRes.stderr);
    const cfg1 = await loadServiceConfig({ dataDir });
    assert.equal(cfg1.channels.feishu.instances.assistant?.templateDir, "templates/personal-assistant");
    assert.match(await readFile(join(dataDir, "config/templates/personal-assistant/prompts/soul.md"), "utf8"), /SOUL\.md/);

    // 2. Add second bot without template, then enable preset via update --preset
    const addPlain = await runCli(
      ["channel", "feishu", "add", "legacy", "--skip-auth", "--data-dir", dataDir],
      cliEnv,
    );
    assert.equal(addPlain.exitCode, 0, addPlain.stderr);
    assert.equal((await loadServiceConfig({ dataDir })).channels.feishu.instances.legacy?.templateDir, undefined);

    const updRes = await runCli(
      ["channel", "feishu", "update", "legacy", "--preset", "personal-assistant", "--data-dir", dataDir],
      cliEnv,
    );
    assert.equal(updRes.exitCode, 0, updRes.stderr);
    assert.match(updRes.stdout, /di service reload/);
    assert.doesNotMatch(updRes.stdout, /SIGHUP/);
    assert.equal((await loadServiceConfig({ dataDir })).channels.feishu.instances.legacy?.templateDir, "templates/personal-assistant");

    // 3. Reject conflicting --preset + --template-dir and unknown preset name
    const conflictRes = await runCli(
      ["channel", "feishu", "update", "legacy", "--preset", "personal-assistant", "--template-dir", "/tmp/x", "--data-dir", dataDir],
      cliEnv,
    );
    assert.notEqual(conflictRes.exitCode, 0);

    const unknownRes = await runCli(
      ["channel", "feishu", "add", "bad", "--skip-auth", "--preset", "unknown-pack", "--data-dir", dataDir],
      cliEnv,
    );
    assert.notEqual(unknownRes.exitCode, 0);

    // 4. Reject --refresh-preset without --preset, and verify backup + update with --refresh-preset
    const badRefreshRes = await runCli(
      ["channel", "feishu", "update", "legacy", "--refresh-preset", "--data-dir", dataDir],
      cliEnv,
    );
    assert.notEqual(badRefreshRes.exitCode, 0);

    const soulPath = join(dataDir, "config/templates/personal-assistant/SOUL.md");
    await writeFile(soulPath, "# Admin Customized Soul\n", "utf8");

    const keepRes = await runCli(
      ["channel", "feishu", "update", "legacy", "--preset", "personal-assistant", "--data-dir", dataDir],
      cliEnv,
    );
    assert.equal(keepRes.exitCode, 0, keepRes.stderr);
    assert.match(keepRes.stdout, /--refresh-preset/);
    assert.equal(await readFile(soulPath, "utf8"), "# Admin Customized Soul\n");

    const refreshRes = await runCli(
      ["channel", "feishu", "update", "legacy", "--preset", "personal-assistant", "--refresh-preset", "--data-dir", dataDir],
      cliEnv,
    );
    assert.equal(refreshRes.exitCode, 0, refreshRes.stderr);
    assert.match(refreshRes.stdout, /备份后更新 1 项/);
    assert.match(refreshRes.stdout, /旧版模板已备份至/);
    assert.match(await readFile(soulPath, "utf8"), /身份与定位/);

    const backupsDir = join(dataDir, "config/templates/.backups");
    const backupEntries = await readdir(backupsDir);
    assert.equal(backupEntries.length, 1);
    assert.equal(
      await readFile(join(backupsDir, backupEntries[0]!, "SOUL.md"), "utf8"),
      "# Admin Customized Soul\n",
    );
    // Preset directory itself remains 100% pure (no manifest or backups leaked inside)
    const presetEntries = await readdir(join(dataDir, "config/templates/personal-assistant"));
    assert.ok(!presetEntries.includes(".manifests"));
    assert.ok(!presetEntries.includes(".backups"));
    assert.ok(!presetEntries.includes(".preset-manifest.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("materializeTemplatePreset auto-upgrades untouched official files via manifest, preserves customized/legacy files, and backs up externally on refresh", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-preset-manifest-"));
  const dataDir = join(root, "data");

  try {
    const v1Files = {
      "SOUL.md": "# Soul v1\n",
      "extensions/soul-memory.js": "// v1 runtime\n",
    };
    const v2Files = {
      "SOUL.md": "# Soul v2\n",
      "extensions/soul-memory.js": "// v2 runtime hardened\n",
      "prompts/extra.md": "# Extra v2\n",
    };

    // 1. Seed v1
    const r1 = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET, { filesOverride: v1Files });
    assert.deepEqual(r1.created.sort(), ["SOUL.md", "extensions/soul-memory.js"]);
    assert.equal(r1.backupDir, undefined);

    // 2. Admin customizes SOUL.md, leaves extensions/soul-memory.js untouched
    const soulPath = join(r1.absoluteDir, "SOUL.md");
    const extPath = join(r1.absoluteDir, "extensions/soul-memory.js");
    await writeFile(soulPath, "# Team Custom Soul\n", "utf8");

    // 3. Upgrade to v2 without refresh: untouched official file upgrades silently, custom file stays protected
    const r2 = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET, { filesOverride: v2Files });
    assert.deepEqual(r2.created, ["prompts/extra.md"]);
    assert.deepEqual(r2.updated, ["extensions/soul-memory.js"]);
    assert.deepEqual(r2.customized, ["SOUL.md"]);
    assert.equal(r2.refreshed.length, 0);
    assert.equal(r2.backupDir, undefined);
    assert.equal(await readFile(extPath, "utf8"), "// v2 runtime hardened\n");
    assert.equal(await readFile(soulPath, "utf8"), "# Team Custom Soul\n");

    // 4. Refresh to v2: backs up customized SOUL.md outside preset dir, updates it to v2
    const r3 = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET, {
      filesOverride: v2Files,
      refresh: true,
    });
    assert.deepEqual(r3.refreshed, ["SOUL.md"]);
    assert.equal(r3.customized.length, 0);
    assert.ok(r3.backupDir && !r3.backupDir.startsWith(r1.absoluteDir));
    assert.equal(await readFile(join(r3.backupDir, "SOUL.md"), "utf8"), "# Team Custom Soul\n");
    assert.equal(await readFile(soulPath, "utf8"), "# Soul v2\n");

    // 5. Legacy directory without manifest: treats differing files conservatively until refresh=true
    await rm(join(dataDir, "config/templates/.manifests/personal-assistant.json"));
    await writeFile(extPath, "// legacy v0.1.18 runtime\n", "utf8");

    const r4 = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET, { filesOverride: v2Files });
    assert.deepEqual(r4.customized, ["extensions/soul-memory.js"]);
    assert.deepEqual(r4.unchanged.sort(), ["SOUL.md", "prompts/extra.md"]);
    assert.equal(await readFile(extPath, "utf8"), "// legacy v0.1.18 runtime\n");

    const r5 = await materializeTemplatePreset(dataDir, PERSONAL_ASSISTANT_PRESET, {
      filesOverride: v2Files,
      refresh: true,
    });
    assert.deepEqual(r5.refreshed, ["extensions/soul-memory.js"]);
    assert.ok(r5.backupDir);
    assert.equal(await readFile(join(r5.backupDir, "extensions/soul-memory.js"), "utf8"), "// legacy v0.1.18 runtime\n");
    assert.equal(await readFile(extPath, "utf8"), "// v2 runtime hardened\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
