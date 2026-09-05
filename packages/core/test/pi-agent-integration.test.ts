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
} from "../src/index.js";

interface MockReply {
  chunks?: string[];
  delayMs?: number;
  status?: number;
  error?: string;
  disconnect?: boolean;
}

async function startMockOpenAI(replies: MockReply[]) {
  let requests = 0;
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    requests += 1;
    for await (const _ of request) { /* consume request body */ }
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
    if (response.destroyed) return;
    send({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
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
  const cases: Array<{ reply: MockReply; code: string }> = [
    { reply: { status: 401, error: "invalid API key" }, code: "auth.required" },
    { reply: { status: 404, error: "model not found" }, code: "model.not_found" },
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
        (error: unknown) => error instanceof Error && "code" in error && error.code === item.code,
      );
    } finally {
      await fixture.close();
    }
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
