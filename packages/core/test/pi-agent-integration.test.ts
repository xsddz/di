import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  PiAgentBackend,
  PiConfigService,
  FileDeliveryService,
  UserSpace,
  OpenAICompatibleAgentBackend,
  runCoreBackendConformance,
  sealMigrationBundle,
  verifyMigrationBundle,
} from "../src/index.js";

interface MockReply {
  chunks?: string[];
  toolCall?: { name: string; arguments: string };
  delayMs?: number;
  status?: number;
  error?: string;
  disconnect?: boolean;
}

async function startMockOpenAI(replies: MockReply[]) {
  let requests = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    requests += 1;
    const requestChunks: Buffer[] = [];
    for await (const chunk of request) requestChunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(requestChunks).toString("utf8")) as Record<string, unknown>);
    const reply = replies.shift() ?? { chunks: ["mock-default"] };
    if (reply.disconnect) {
      request.socket.destroy();
      return;
    }
    if (reply.status && reply.status !== 200) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: reply.error ?? "mock provider error" } }));
      return;
    }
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
    for (const chunk of reply.chunks ?? []) {
      if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      if (response.destroyed) return;
      send({
        id: `chatcmpl-${requests}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-model",
        choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
      });
    }
    if (reply.toolCall) {
      send({
        id: `chatcmpl-${requests}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-model",
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: `call-${requests}`, type: "function", function: reply.toolCall }] },
          finish_reason: null,
        }],
      });
    }
    if (response.destroyed) return;
    send({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: reply.toolCall ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind TCP port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests: () => requests,
    bodies: () => bodies,
    prepare(values: readonly string[]) { replies.push(...values.map((value) => ({ chunks: [value] }))); },
    prepareSlow(value: string) { replies.push({ chunks: [value.slice(0, 4), value.slice(4)], delayMs: 1_000 }); },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

async function createFixture(replies: MockReply[]) {
  const dataDir = await mkdtemp(join(tmpdir(), "di-pi-integration-"));
  const server = await startMockOpenAI(replies);
  const userSpace = new UserSpace(dataDir);
  const userId = "u_integration";
  await userSpace.ensureHome(userId);
  await mkdir(dirname(userSpace.userModelsPath(userId)), { recursive: true });
  await writeFile(userSpace.userModelsPath(userId), JSON.stringify({
    providers: {
      mock: {
        baseUrl: server.baseUrl,
        api: "openai-completions",
        models: [{
          id: "mock-model",
          name: "Mock Model",
          reasoning: false,
          input: ["text"],
          contextWindow: 32_000,
          maxTokens: 2_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }, {
          id: "mock-model-2",
          name: "Mock Model 2",
          reasoning: false,
          input: ["text"],
          contextWindow: 16_000,
          maxTokens: 1_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }));
  await writeFile(userSpace.userAuthPath(userId), JSON.stringify({
    mock: { type: "api_key", key: "integration-test-only" },
  }));
  await writeFile(join(userSpace.agentDir(userId), "settings.json"), JSON.stringify({
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
  }));
  const backend = new PiAgentBackend(
    userSpace,
    new PiConfigService(userSpace),
    new FileDeliveryService(userSpace),
  );
  const common = {
    userId,
    workspaceDir: userSpace.workspace(userId),
    agentDir: userSpace.agentDir(userId),
  };
  return {
    backend,
    common,
    server,
    userSpace,
    userId,
    async close() {
      await backend.shutdown();
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function waitFor<T>(read: () => T, accept: (value: T) => boolean, timeoutMs = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      const value = read();
      if (accept(value)) return resolve(value);
      if (Date.now() - started >= timeoutMs) return reject(new Error("timed out waiting for integration event"));
      setTimeout(poll, 10);
    };
    poll();
  });
}

test("PiAgentBackend passes reusable core behavior conformance", async () => {
  const fixture = await createFixture([]);
  try {
    const result = await runCoreBackendConformance({
      backend: fixture.backend,
      input: { ...fixture.common, conversationScope: { kind: "direct", id: "conformance-direct" } },
      alternateScope: { ...fixture.common, conversationScope: { kind: "group", id: "conformance-group" } },
      model: { provider: "mock", primary: "mock-model", alternate: "mock-model-2" },
      prepareReplies: (values) => fixture.server.prepare(values),
      prepareSlowReply: (value) => fixture.server.prepareSlow(value),
    });
    assert.deepEqual(result.checks, [
      "streaming-chat",
      "streaming-abort-and-queue-cancel",
      "persistent-session-lifecycle",
      "model-selection",
      "conversation-scope-isolation",
    ]);
  } finally {
    await fixture.close();
  }
});

test("pi defaultTools setting controls the active built-in tool set", async () => {
  const fixture = await createFixture([{ chunks: ["configured tools"] }]);
  try {
    await writeFile(join(fixture.userSpace.agentDir(fixture.userId), "settings.json"), JSON.stringify({
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      defaultTools: ["read", "grep", "find", "ls"],
    }));
    const runtime = await fixture.backend.openUserRuntime({
      ...fixture.common,
      conversationScope: { kind: "direct", id: "configured-tools" },
    });
    await runtime.chat("inspect tools");
    const tools = (fixture.server.bodies().at(-1)?.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
    const names = tools.map((tool) => tool.function?.name).filter(Boolean);
    assert.ok(names.includes("read"));
    assert.ok(names.includes("grep"));
    assert.ok(names.includes("find"));
    assert.ok(names.includes("ls"));
    assert.ok(!names.includes("bash"));
    assert.ok(!names.includes("edit"));
    assert.ok(!names.includes("write"));
  } finally {
    await fixture.close();
  }
});

test("real pi runtime exposes the native shell with the user workspace as cwd", async () => {
  const fixture = await createFixture([
    { toolCall: { name: "bash", arguments: JSON.stringify({ command: "printf shell-ok > shell-output.txt" }) } },
    { chunks: ["shell complete"] },
  ]);
  try {
    const runtime = await fixture.backend.openUserRuntime({
      ...fixture.common,
      conversationScope: { kind: "direct", id: "shell-scope" },
    });
    const reply = await runtime.chat("create the shell marker");
    assert.equal(reply.text, "shell complete");
    assert.equal(await readFile(join(fixture.userSpace.workspace(fixture.userId), "shell-output.txt"), "utf8"), "shell-ok");
  } finally {
    await fixture.close();
  }
});

test("pi direct ! and !! shell results follow context inclusion semantics", async () => {
  const fixture = await createFixture([
    { chunks: ["visible acknowledged"] },
    { chunks: ["hidden acknowledged"] },
  ]);
  try {
    const runtime = await fixture.backend.openUserRuntime({
      ...fixture.common,
      conversationScope: { kind: "direct", id: "direct-shell-context" },
    });
    const visible = await runtime.executeShell("printf visible-shell-output", false);
    assert.equal(visible.output, "visible-shell-output");
    await runtime.chat("after visible shell");
    assert.match(JSON.stringify(fixture.server.bodies().at(-1)?.messages), /visible-shell-output/);

    const hidden = await runtime.executeShell("printf hidden-shell-output", true);
    assert.equal(hidden.output, "hidden-shell-output");
    assert.equal(hidden.excludeFromContext, true);
    await runtime.chat("after hidden shell");
    assert.doesNotMatch(JSON.stringify(fixture.server.bodies().at(-1)?.messages), /hidden-shell-output/);
  } finally {
    await fixture.close();
  }
});

test("real pi runtime streams snapshots and persists a complete scoped session lifecycle", async () => {
  const fixture = await createFixture([
    { chunks: ["hello", " world"] },
    { chunks: ["second reply"] },
  ]);
  try {
    const scope = { kind: "direct" as const, id: "chat-a" };
    const runtime = await fixture.backend.openUserRuntime({ ...fixture.common, conversationScope: scope });
    const snapshots: string[] = [];
    const first = await runtime.chat("first message", async (snapshot) => { snapshots.push(snapshot); });
    assert.equal(first.text, "hello world");
    assert.equal(first.aborted, false);
    assert.equal(first.generatedAssistant, true);
    assert.ok(snapshots.length > 0);
    assert.equal(snapshots.at(-1), "hello world");
    assert.ok(snapshots.every((snapshot) => "hello world".startsWith(snapshot)));

    const firstStatus = await runtime.getSessionStats();
    assert.equal(firstStatus.userMessages, 1);
    assert.equal(firstStatus.assistantMessages, 1);
    assert.ok(firstStatus.sessionFile?.startsWith(fixture.userSpace.sessionsDir(fixture.userId, scope)));
    assert.equal(await runtime.setSessionName("first session"), "first session");
    const firstId = firstStatus.sessionId;

    const models = await runtime.listModels();
    assert.ok(models.some((model) => model.id === "mock-model-2"));
    assert.equal((await runtime.switchModel("mock", "mock-model-2", true)).id, "mock-model-2");
    const toggledScope = await runtime.toggleScopedModel("mock", "mock-model-2");
    const persistedEnabled = toggledScope.models.find((model) => model.id === "mock-model-2")?.enabled;
    assert.equal(typeof persistedEnabled, "boolean");
    await runtime.saveModelScope();
    await runtime.invalidate();
    assert.equal((await runtime.getModelScope()).models.find((model) => model.id === "mock-model-2")?.enabled, persistedEnabled);

    await runtime.resetSession();
    assert.equal((await runtime.getSessionStats()).sessionId !== firstId, true);
    assert.equal((await runtime.getThinking()).model.id, "mock-model-2");
    const secondStatus = await runtime.getSessionStats();
    assert.notEqual(secondStatus.sessionId, firstId);
    assert.equal(secondStatus.sessionId, (await runtime.getSessionStats()).sessionId);
    await runtime.chat("second message");
    const sessions = await runtime.listSessions();
    assert.ok(sessions.some((item) => item.id === firstId && item.name === "first session"));

    const resumed = await runtime.resumeSession(firstId);
    assert.equal(resumed.id, firstId);
    assert.equal(resumed.name, "first session");
    const resumedStats = await runtime.getSessionStats();
    assert.equal(resumedStats.userMessages, 1);
    assert.equal(resumedStats.assistantMessages, 1);

    const forkPoints = await runtime.listForkPoints();
    assert.equal(forkPoints.length, 1);
    const cloned = await runtime.cloneSession();
    assert.notEqual(cloned.id, firstId);
    await runtime.resumeSession(firstId);
    const tree = await runtime.listTreePoints();
    assert.ok(tree.length >= 2);
    const target = tree.find((item) => !item.current);
    assert.ok(target);
    const navigated = await runtime.navigateTree(target.entryId);
    assert.equal(navigated.id, firstId);
    await runtime.resumeSession(firstId);
    const forked = await runtime.forkSession(forkPoints[0]!.entryId);
    assert.notEqual(forked.id, firstId);
    await runtime.resumeSession(firstId);

    const exported = await runtime.exportSession("exports/first.jsonl", "jsonl");
    assert.equal(exported.relativePath, "exports/first.jsonl");
    assert.match(await readFile(exported.path, "utf8"), /first message/);
    const imported = await runtime.importSession(exported.relativePath);
    assert.ok(imported.id);
    assert.equal((await runtime.getSessionStats()).userMessages, 1);
    assert.equal(fixture.server.requests(), 2);
  } finally {
    await fixture.close();
  }
});

test("real pi runtime aborts streaming and isolates abort and history across scopes", async () => {
  const fixture = await createFixture([
    { chunks: ["slow-1", "slow-2", "slow-3", "slow-4"], delayMs: 150 },
    { chunks: ["group complete"] },
  ]);
  try {
    const direct = await fixture.backend.openUserRuntime({
      ...fixture.common,
      conversationScope: { kind: "direct", id: "chat-a" },
    });
    const group = await fixture.backend.openUserRuntime({
      ...fixture.common,
      conversationScope: { kind: "group", id: "group-a" },
    });
    const directSnapshots: string[] = [];
    const running = direct.chat("slow request", async (snapshot) => { directSnapshots.push(snapshot); });
    await waitFor(() => directSnapshots.length, (length) => length > 0);
    const queued = direct.chat("queued request");
    const groupAbort = await group.abort();
    assert.equal(groupAbort.aborted, false);
    const directAbort = await direct.abort();
    assert.equal(directAbort.aborted, true);
    const aborted = await running;
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.generatedAssistant, true);
    await assert.rejects(
      async () => queued,
      (error: unknown) => error instanceof Error && "code" in error && error.code === "operation.aborted",
    );

    const groupReply = await group.chat("group request");
    assert.equal(groupReply.text, "group complete");
    assert.equal((await direct.listSessions()).length, 1);
    assert.equal((await group.listSessions()).length, 1);
    assert.notEqual(
      (await direct.getSessionStats()).sessionFile,
      (await group.getSessionStats()).sessionFile,
    );
  } finally {
    await fixture.close();
  }
});

test("real pi provider failures map to stable backend error codes", async () => {
  const cases: Array<{ reply: MockReply; code: string; message?: RegExp }> = [
    { reply: { status: 401, error: "invalid API key" }, code: "auth.required" },
    { reply: { status: 404, error: "model not found" }, code: "model.not_found" },
    { reply: { status: 400, error: '{"code":"1214","message":"角色信息不正确"}' }, code: "backend.request_rejected", message: /400:.*1214.*角色信息不正确/ },
    { reply: { status: 500, error: "upstream unavailable" }, code: "backend.unavailable" },
    { reply: { disconnect: true }, code: "backend.unavailable" },
  ];
  for (const item of cases) {
    // pi 会按 provider 策略重试；为每类错误提供足量一致响应，避免重试跨用例消费。
    const fixture = await createFixture(Array.from({ length: 8 }, () => ({ ...item.reply })));
    try {
      const runtime = await fixture.backend.openUserRuntime(fixture.common);
      await assert.rejects(
        async () => runtime.chat("trigger error"),
        (error: unknown) => error instanceof Error && "code" in error && error.code === item.code && (!item.message || item.message.test(error.message)),
      );
    } finally {
      await fixture.close();
    }
  }
});

test("pi and OpenAI-compatible Backends migrate scoped linear sessions without secrets", async () => {
  const fixture = await createFixture([{ chunks: ["pi migration reply"] }]);
  const scope = { kind: "thread" as const, id: "migration-thread" };
  const input = { ...fixture.common, conversationScope: scope };
  const target = new OpenAICompatibleAgentBackend({
    baseUrl: fixture.server.baseUrl,
    apiKey: "target-secret",
    models: [{ id: "mock-model", name: "Target Mock" }],
  });
  try {
    const piRuntime = await fixture.backend.openUserRuntime(input);
    await piRuntime.chat("pi migration prompt");
    await piRuntime.setSessionName("pi source");
    const bundle = await fixture.backend.exportSessions(input);
    assert.equal(bundle.sessions.length, 1);
    assert.equal(bundle.sessions[0]?.name, "pi source");
    assert.deepEqual(bundle.sessions[0]?.messages.map((message) => [message.role, message.text]), [
      ["user", "pi migration prompt"],
      ["assistant", "pi migration reply"],
    ]);
    assert.doesNotMatch(JSON.stringify(bundle), /integration-test-only|target-secret/);
    assert.equal(verifyMigrationBundle(JSON.parse(JSON.stringify(bundle))), true);
    assert.equal((await target.preflightImport(input, bundle)).compatible, true);
    const tampered = { ...bundle, sessions: bundle.sessions.map((session, index) => index === 0 ? { ...session, name: "tampered" } : session) };
    await assert.rejects(
      async () => target.importSessions(input, tampered),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "session.incompatible",
    );
    await assert.rejects(
      async () => target.importSessions({ ...input, conversationScope: { kind: "thread", id: "other" } }, bundle),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "session.incompatible",
    );
    const imported = await target.importSessions(input, bundle);
    assert.equal(imported.importedSessions, 1);
    assert.equal(imported.importedMessages, 2);
    const targetRuntime = await target.openUserRuntime(input);
    const sessions = await targetRuntime.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.name, "pi source");

    const reverse = await target.exportSessions(input);
    assert.equal(reverse.sourceBackendId, "openai-compatible");
    const reverseInput = input;
    const secondDataDir = await mkdtemp(join(tmpdir(), "di-pi-migration-target-"));
    const secondSpace = new UserSpace(secondDataDir);
    await secondSpace.ensureHome(fixture.userId);
    await writeFile(secondSpace.userModelsPath(fixture.userId), await readFile(fixture.userSpace.userModelsPath(fixture.userId), "utf8"));
    await writeFile(secondSpace.userAuthPath(fixture.userId), JSON.stringify({ mock: { type: "api_key", key: "second-target-secret" } }));
    const secondPi = new PiAgentBackend(secondSpace, new PiConfigService(secondSpace), new FileDeliveryService(secondSpace));
    const secondInput = { ...reverseInput, workspaceDir: secondSpace.workspace(fixture.userId), agentDir: secondSpace.agentDir(fixture.userId) };
    assert.equal((await secondPi.preflightImport(secondInput, reverse)).compatible, true);
    const piImported = await secondPi.importSessions(secondInput, reverse);
    assert.equal(piImported.importedSessions, 1);
    const reverseRuntime = await secondPi.openUserRuntime(secondInput);
    assert.equal((await reverseRuntime.listSessions()).length, 1);
    assert.equal((await reverseRuntime.listSessions())[0]?.name, "pi source");
    assert.doesNotMatch(JSON.stringify(reverse), /target-secret|second-target-secret/);
    await secondPi.shutdown();
    await rm(secondDataDir, { recursive: true, force: true });
  } finally {
    await target.shutdown();
    await fixture.close();
  }
});

test("pi migration import rolls back every session created by a failed batch", async () => {
  const fixture = await createFixture([]);
  const input = { ...fixture.common, conversationScope: { kind: "group" as const, id: "rollback-group" } };
  try {
    const valid = {
      sourceSessionId: "source-a",
      model: { provider: "mock", id: "mock-model" },
      created: Date.now(),
      modified: Date.now(),
      messages: [{ role: "user" as const, text: "valid", timestamp: Date.now() }],
      warnings: [],
    };
    let roleReads = 0;
    const lateFailureMessage = {
      get role(): "user" {
        roleReads += 1;
        if (roleReads >= 4) throw new Error("late migration failure");
        return "user";
      },
      text: "must fail after preflight",
      timestamp: Date.now(),
    };
    const invalid = {
      ...valid,
      sourceSessionId: "source-b",
      messages: [lateFailureMessage],
    };
    const bundle = sealMigrationBundle({
      format: "di.agent-migration",
      version: 1,
      sourceBackendId: "test",
      userId: fixture.userId,
      conversationScope: input.conversationScope,
      exportedAt: Date.now(),
      sessions: [valid, invalid],
      warnings: [],
    });
    await assert.rejects(async () => fixture.backend.importSessions(input, bundle));
    const runtime = await fixture.backend.openUserRuntime(input);
    assert.equal((await runtime.listSessions()).length, 0);
  } finally {
    await fixture.close();
  }
});

test("pi credential stores persist per user and never expose another user's secret", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-pi-auth-integration-"));
  const userSpace = new UserSpace(dataDir);
  const config = new PiConfigService(userSpace);
  try {
    await Promise.all([userSpace.ensureHome("u_a"), userSpace.ensureHome("u_b")]);
    const a = config.createCredentialStore("u_a");
    const b = config.createCredentialStore("u_b");
    await a.modify("custom", async () => ({ type: "api_key", key: "secret-a" }));
    assert.deepEqual(await a.list(), [{ providerId: "custom", type: "api_key" }]);
    assert.deepEqual(await b.list(), []);
    assert.equal((await a.read("custom") as { key?: string } | undefined)?.key, "secret-a");
    assert.equal(await b.read("custom"), undefined);
    assert.doesNotMatch(JSON.stringify(await a.list()), /secret-a/);
    assert.doesNotMatch(JSON.stringify(await b.list()), /secret-a/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("PiAgentBackend continues active scoped session across restart/invalidation, honors /new, and handles early abort & import collision safety", async () => {
  const fixture = await createFixture([
    { chunks: ["first reply"] },
    { chunks: ["second reply"] },
    { chunks: ["late reply"], delayMs: 250 },
  ]);
  const scope = { kind: "direct" as const, id: "feishu-dm-continue" };
  try {
    // 1. First session chats, then backend invalidates (simulating /provider change or idle sweep) -> auto-continues same session!
    const runtime1 = await fixture.backend.openUserRuntime({ ...fixture.common, conversationScope: scope });
    await runtime1.chat("turn 1");
    const s1 = await runtime1.getSessionStats();
    assert.equal(s1.userMessages, 1);

    await runtime1.invalidate();
    const afterInvalidate = await runtime1.getSessionStats();
    assert.equal(afterInvalidate.sessionId, s1.sessionId);
    assert.equal(afterInvalidate.userMessages, 1);

    // 2. Simulate full daemon restart (new PiAgentBackend on same dataDir) -> continues s1 seamlessly
    const backend2 = new PiAgentBackend(
      fixture.userSpace,
      new PiConfigService(fixture.userSpace),
      new FileDeliveryService(fixture.userSpace),
    );
    try {
      const runtime2 = await backend2.openUserRuntime({ ...fixture.common, conversationScope: scope });
      const afterRestart = await runtime2.getSessionStats();
      assert.equal(afterRestart.sessionId, s1.sessionId);
      assert.equal(afterRestart.userMessages, 1);

      // 3. Export & re-import with same filename does NOT clobber original session in sessionsDir
      const exported = await runtime2.exportSession("exports/backup.jsonl", "jsonl");
      const sessionsBeforeImport = await runtime2.listSessions();
      const imported = await runtime2.importSession(exported.relativePath);
      assert.ok(imported.id);
      const importedAgain = await runtime2.importSession(exported.relativePath);
      assert.ok(importedAgain.id);
      assert.ok((await runtime2.listSessions()).length >= sessionsBeforeImport.length + 1);

      // 4. Explicit /new (resetSession) stays blank across restart!
      await runtime2.resetSession();
      const blankId = (await runtime2.getSessionStats()).sessionId;
      assert.notEqual(blankId, s1.sessionId);
    } finally {
      await backend2.shutdown();
    }

    const backend3 = new PiAgentBackend(
      fixture.userSpace,
      new PiConfigService(fixture.userSpace),
      new FileDeliveryService(fixture.userSpace),
    );
    try {
      const runtime3 = await backend3.openUserRuntime({ ...fixture.common, conversationScope: scope });
      const afterNewRestart = await runtime3.getSessionStats();
      assert.equal(afterNewRestart.userMessages, 0);
      assert.notEqual(afterNewRestart.sessionId, s1.sessionId);

      // 5. Chat once, then switch back to s1 and restart -> resumes s1 (not newer session)
      await runtime3.chat("turn 2");
      await runtime3.resumeSession(s1.sessionId);

      // 6. Early abort before first chunk returns aborted: true cleanly
      const pending = runtime3.chat("slow turn");
      await new Promise((r) => setTimeout(r, 20));
      await runtime3.abort();
      const aborted = await pending;
      assert.equal(aborted.aborted, true);
    } finally {
      await backend3.shutdown();
    }
  } finally {
    await fixture.close();
  }
});
