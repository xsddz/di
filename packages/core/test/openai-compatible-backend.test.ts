import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenAICompatibleAgentBackend,
  runBasicBackendConformance,
  runCoreBackendConformance,
} from "../src/index.js";

async function mockServer() {
  const replies: Array<{ text: string; delayMs?: number }> = [];
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions") return void response.writeHead(404).end();
    for await (const _ of request) { /* consume */ }
    const reply = replies.shift() ?? { text: "default" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of [reply.text.slice(0, Math.ceil(reply.text.length / 2)), reply.text.slice(Math.ceil(reply.text.length / 2))]) {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`);
      if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    prepare(values: readonly string[]) { replies.push(...values.map((text) => ({ text }))); },
    prepareSlow(text: string) { replies.push({ text, delayMs: 1_000 }); },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function backend(baseUrl: string) {
  return new OpenAICompatibleAgentBackend({
    baseUrl,
    apiKey: "test-only",
    models: [
      { id: "model-a", contextWindow: 32_000 },
      { id: "model-b", contextWindow: 16_000 },
    ],
  });
}

test("OpenAI-compatible Backend passes basic protocol conformance", async () => {
  const server = await mockServer();
  try {
    const result = await runBasicBackendConformance(backend(server.baseUrl));
    assert.equal(result.backendId, "openai-compatible");
    assert.ok(result.checks.includes("conversation-scope"));
  } finally {
    await server.close();
  }
});

test("OpenAI-compatible Backend passes reusable core behavior conformance", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-openai-compatible-"));
  const server = await mockServer();
  const implementation = backend(server.baseUrl);
  try {
    const common = {
      userId: "u_conformance",
      workspaceDir: join(dataDir, "workspace"),
      agentDir: join(dataDir, "agent"),
    };
    const result = await runCoreBackendConformance({
      backend: implementation,
      input: { ...common, conversationScope: { kind: "direct", id: "direct-a" } },
      alternateScope: { ...common, conversationScope: { kind: "group", id: "group-a" } },
      model: { provider: "openai-compatible", primary: "model-a", alternate: "model-b" },
      prepareReplies: (values) => server.prepare(values),
      prepareSlowReply: (value) => server.prepareSlow(value),
    });
    assert.deepEqual(result.checks, [
      "streaming-chat",
      "streaming-abort-and-queue-cancel",
      "persistent-session-lifecycle",
      "model-selection",
      "conversation-scope-isolation",
    ]);
  } finally {
    await implementation.shutdown();
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("OpenAI-compatible Backend restores persistent scoped sessions after backend recreation", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-openai-compatible-restart-"));
  const server = await mockServer();
  const input = {
    userId: "u_restart",
    workspaceDir: join(dataDir, "workspace"),
    agentDir: join(dataDir, "agent"),
    conversationScope: { kind: "thread" as const, id: "thread-restart" },
  };
  server.prepare(["persisted reply"]);
  const first = backend(server.baseUrl);
  try {
    const runtime = await first.openUserRuntime(input);
    await runtime.chat("persisted prompt");
    await runtime.setSessionName("persisted session");
  } finally {
    await first.shutdown();
  }
  const second = backend(server.baseUrl);
  try {
    const runtime = await second.openUserRuntime(input);
    const sessions = await runtime.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.name, "persisted session");
    const stats = await runtime.getSessionStats();
    assert.equal(stats.userMessages, 1);
    assert.equal(stats.assistantMessages, 1);
  } finally {
    await second.shutdown();
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("OpenAI-compatible Backend isolates user credentials and maps provider errors", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-openai-compatible-auth-"));
  let seenAuthorization = "";
  let responseStatus = 401;
  const server = createServer(async (request, response) => {
    seenAuthorization = String(request.headers.authorization ?? "");
    for await (const _ of request) { /* consume */ }
    response.writeHead(responseStatus, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: responseStatus === 400 ? "invalid role" : "invalid API key" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind");
  const implementation = new OpenAICompatibleAgentBackend({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    models: [{ id: "model-a" }],
    resolveApiKey: (userId) => userId === "u_a" ? "secret-a" : undefined,
  });
  try {
    const common = { workspaceDir: join(dataDir, "workspace"), agentDir: join(dataDir, "agent") };
    const a = await implementation.openUserRuntime({ ...common, userId: "u_a" });
    await assert.rejects(
      async () => a.chat("hello"),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "auth.required",
    );
    assert.equal(seenAuthorization, "Bearer secret-a");
    responseStatus = 400;
    await assert.rejects(
      async () => a.chat("incompatible request"),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "backend.request_rejected" && /400:.*invalid role/.test(error.message),
    );
    const b = await implementation.openUserRuntime({ ...common, userId: "u_b" });
    await assert.rejects(
      async () => b.chat("hello"),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "auth.required",
    );
    assert.equal(seenAuthorization, "Bearer secret-a");
  } finally {
    await implementation.shutdown();
    server.closeAllConnections();
    server.close();
    await once(server, "close");
    await rm(dataDir, { recursive: true, force: true });
  }
});
