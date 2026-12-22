/**
 * pi SDK 升级回归契约测试（覆盖 docs/implementations/pi-backend.md 升级清单）。
 * 未来升级 @earendil-works/pi-* 版本时，运行本测试即可快速验证全部关键耦合点。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PiService } from "../src/index.js";

async function createContractFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "di-pi-sdk-contract-"));
  const service = new PiService({ dataDir });
  await service.admin.setCustomProvider({
    id: "contract",
    baseUrl: "http://127.0.0.1:9/v1",
    protocol: "openai-completions",
    models: [
      { id: "reasoner", name: "Reasoner", reasoning: true, input: ["text"], contextWindow: 64_000, maxTokens: 4_096 },
      { id: "fast", name: "Fast", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 2_048 },
    ],
  });
  await service.admin.setApiKey("contract", "global-contract-key");
  await service.admin.setDefaultModel("contract/reasoner");
  const user = await service.getLocalUser();
  await service.userSpace.ensureHome(user.userId);
  return {
    dataDir,
    service,
    user,
    agentDir: service.userSpace.agentDir(user.userId),
    workspaceDir: service.userSpace.workspace(user.userId),
    async close() {
      await service.shutdown();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("pi SDK contract: model persist vs session-only, thinking levels, model scope and safe settings", async () => {
  const fixture = await createContractFixture();
  try {
    const runtime = await fixture.service.chat.openUserRuntime({
      userId: fixture.user.userId,
      workspaceDir: fixture.workspaceDir,
      agentDir: fixture.agentDir,
    });

    // 1. Model selection: session-only must not overwrite persisted defaultModel
    const models = await runtime.listModels();
    assert.equal(models.find((m) => m.current)?.id, "reasoner");
    await runtime.switchModel("contract", "fast", false);
    assert.equal((await runtime.listModels()).find((m) => m.current)?.id, "fast");
    const settingsAfterSessionSwitch = JSON.parse(
      await readFile(join(fixture.agentDir, "settings.json"), "utf-8"),
    ) as { defaultModel?: string };
    assert.equal(settingsAfterSessionSwitch.defaultModel, "reasoner");

    // Persistent switch writes defaultProvider/defaultModel
    await runtime.switchModel("contract", "fast", true);
    const settingsAfterPersist = JSON.parse(
      await readFile(join(fixture.agentDir, "settings.json"), "utf-8"),
    ) as { defaultProvider?: string; defaultModel?: string };
    assert.equal(settingsAfterPersist.defaultProvider, "contract");
    assert.equal(settingsAfterPersist.defaultModel, "fast");

    // 2. Thinking levels reflect model capability (non-reasoning vs reasoning)
    const fastThinking = await runtime.getThinking();
    assert.equal(fastThinking.supported, false);
    await runtime.switchModel("contract", "reasoner", false);
    const reasonerThinking = await runtime.getThinking();
    assert.equal(reasonerThinking.supported, true);
    assert.ok(reasonerThinking.available.includes("high"));
    const updatedThinking = await runtime.setThinking("high", true);
    assert.equal(updatedThinking.current, "high");

    // 3. Model scope toggle, save, and reset-clear
    const toggled = await runtime.toggleScopedModel("contract", "fast");
    assert.equal(toggled.allEnabled, false);
    await runtime.saveModelScope();
    const afterSaveScope = JSON.parse(
      await readFile(join(fixture.agentDir, "settings.json"), "utf-8"),
    ) as { enabledModels?: string[] };
    assert.deepEqual(afterSaveScope.enabledModels, ["contract/reasoner"]);
    const reset = await runtime.resetModelScope(true);
    assert.equal(reset.allEnabled, true);
    const afterResetScope = JSON.parse(
      await readFile(join(fixture.agentDir, "settings.json"), "utf-8"),
    ) as { enabledModels?: string[] };
    assert.equal(afterResetScope.enabledModels, undefined);

    // 4. Safe settings persist and reflect immediately
    const initialSafe = await runtime.getSafeSettings();
    const toggledBlock = await runtime.setSafeSetting("blockImages", !initialSafe.blockImages);
    assert.equal(toggledBlock.blockImages, !initialSafe.blockImages);
    const toggledSkills = await runtime.setSafeSetting("enableSkillCommands", false);
    assert.equal(toggledSkills.enableSkillCommands, false);
  } finally {
    await fixture.close();
  }
});

test("pi SDK contract: resource discovery (prompts, skills, extensions), reload, and session export/stats", async () => {
  const fixture = await createContractFixture();
  try {
    await mkdir(join(fixture.agentDir, "prompts"), { recursive: true });
    await mkdir(join(fixture.agentDir, "skills", "hello-skill"), { recursive: true });
    await mkdir(join(fixture.agentDir, "extensions"), { recursive: true });

    await writeFile(join(fixture.agentDir, "prompts", "brief.md"), "Summarize concisely.", "utf-8");
    await writeFile(
      join(fixture.agentDir, "skills", "hello-skill", "SKILL.md"),
      "---\nname: hello-skill\ndescription: Contract skill\n---\nBody\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentDir, "extensions", "contract-ext.ts"),
      `export default function (pi) {
        pi.registerCommand("contract-ping", {
          description: "Contract extension command",
          handler: async () => {}
        });
      }\n`,
      "utf-8",
    );

    const runtime = await fixture.service.chat.openUserRuntime({
      userId: fixture.user.userId,
      workspaceDir: fixture.workspaceDir,
      agentDir: fixture.agentDir,
    });

    const commands = await runtime.listResourceCommands();
    assert.ok(commands.some((c) => c.name === "brief" && c.kind === "prompt"));
    assert.ok(commands.some((c) => c.name === "skill:hello-skill" && c.kind === "skill"));
    assert.ok(commands.some((c) => c.name === "contract-ping" && c.kind === "extension"));

    // Turning off enableSkillCommands hides /skill:* commands
    await runtime.setSafeSetting("enableSkillCommands", false);
    const withoutSkills = await runtime.listResourceCommands();
    assert.ok(!withoutSkills.some((c) => c.kind === "skill"));
    await runtime.setSafeSetting("enableSkillCommands", true);

    // Direct shell, session naming, reload, import/export HTML+JSONL, tree, and stats
    const shell = await runtime.executeShell("printf pi-contract-ok", false);
    assert.equal(shell.exitCode, 0);
    assert.match(shell.output, /pi-contract-ok/);
    assert.equal(await runtime.setSessionName("Contract Session"), "Contract Session");
    assert.equal(await runtime.getSessionName(), "Contract Session");
    await runtime.reload();

    const exportedJsonl = await runtime.exportSession("exports/contract.jsonl", "jsonl");
    assert.equal(exportedJsonl.format, "jsonl");
    assert.ok((await readFile(exportedJsonl.path, "utf-8")).length > 0);

    // Import exported JSONL and verify HTML export + tree + stats
    const imported = await runtime.importSession(exportedJsonl.relativePath);
    assert.ok(imported.id);
    const treePoints = await runtime.listTreePoints();
    assert.ok(treePoints.length > 0);
    const exportedHtml = await runtime.exportSession("exports/contract.html", "html");
    assert.equal(exportedHtml.format, "html");
    assert.ok((await readFile(exportedHtml.path, "utf-8")).toLowerCase().includes("html"));

    const stats = await runtime.getSessionStats();
    assert.ok(stats.sessionId);
    assert.ok(Array.isArray(stats.usageBreakdown));
    assert.ok(typeof stats.cacheWaste?.missCount === "number");

    // Verify pi 1.8+/1.10+ session lifecycle stays inside user sessionsDir across import/reset/resume
    const beforeResetId = imported.id;
    await runtime.resetSession();
    const sessions = await runtime.listSessions();
    assert.ok(sessions.some((item) => item.id === beforeResetId));
    const resumed = await runtime.resumeSession(beforeResetId);
    assert.equal(resumed.id, beforeResetId);

    // Verify pi 0.87+/1.8+ SessionEntry types (usage & context_edit) project cleanly in stats and tree
    const rawJsonl = (await readFile(exportedJsonl.path, "utf-8")).trim().split("\n");
    const lastEntry = JSON.parse(rawJsonl[rawJsonl.length - 1]!) as { id: string };
    const usageEntry = {
      type: "usage",
      id: "u1100001",
      parentId: lastEntry.id,
      timestamp: new Date().toISOString(),
      kind: "cache_warm",
      provider: "contract",
      model: "reasoner",
      usage: {
        input: 120,
        output: 30,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      },
    };
    const contextEditEntry = {
      type: "context_edit",
      id: "ce110001",
      parentId: usageEntry.id,
      timestamp: new Date().toISOString(),
      targetId: lastEntry.id,
      replacement: null,
    };
    await writeFile(
      join(fixture.workspaceDir, "exports", "v110-entries.jsonl"),
      `${[...rawJsonl, JSON.stringify(usageEntry), JSON.stringify(contextEditEntry)].join("\n")}\n`,
      "utf-8",
    );
    await runtime.importSession("exports/v110-entries.jsonl");
    const v110Tree = await runtime.listTreePoints();
    assert.ok(v110Tree.some((point) => point.label.includes("用量记录：contract/reasoner")));
    assert.ok(v110Tree.some((point) => point.label.includes("上下文编辑")));
    const v110Stats = await runtime.getSessionStats();
    assert.ok(
      v110Stats.usageBreakdown?.some((item) => item.key === "contract/reasoner" && item.tokens === 150 && item.cost >= 0.003),
    );
  } finally {
    await fixture.close();
  }
});
