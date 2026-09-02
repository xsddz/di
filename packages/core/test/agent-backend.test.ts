import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BaseAgentBackend, BaseUserAgentRuntime, PiService, runBasicBackendConformance } from "../src/index.js";
import type { AgentBackendCapabilities, ChatReply } from "../src/backend/types.js";

class FakeAgentBackend extends BaseAgentBackend {
  readonly id = "fake";
  readonly capabilities: AgentBackendCapabilities = {
    sessions: { persistent: false, tree: false, fork: false, import: false, export: [] },
    conversation: { streaming: false, abort: false, compaction: false, images: false },
    models: { selection: false, persistentDefault: false, thinking: false, scopedModels: false, discovery: false },
    authentication: [],
    settings: false,
    resources: { promptTemplates: false, skills: false, extensionCommands: false, reload: false },
  };

  async openUserRuntime(input: { userId: string }) {
    return new FakeUserRuntime(input.userId, this.id, this.capabilities);
  }
}

class FakeUserRuntime extends BaseUserAgentRuntime {
  async chat(): Promise<ChatReply> {
    return {
      text: "fake-ok",
      aborted: false,
      generatedAssistant: true,
      model: { provider: "fake", id: "fake" },
      context: undefined,
    };
  }
}

function message(id: string, text: string) {
  return {
    id,
    platform: "local",
    platformUserId: "backend-test",
    type: "text" as const,
    text,
    timestamp: Date.now(),
  };
}

test("basic backend conformance checks unsupported behavior and idempotent shutdown", async () => {
  const result = await runBasicBackendConformance(new FakeAgentBackend());
  assert.equal(result.backendId, "fake");
  assert.deepEqual(result.checks, [
    "identity",
    "capabilities",
    "user-runtime",
    "unsupported-error",
    "idempotent-runtime-dispose",
    "invalidated-runtime-guard",
    "idempotent-shutdown",
  ]);
});

test("PiService uses injected backend and capability-driven command guards", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-backend-test-"));
  const service = new PiService({ dataDir, backend: new FakeAgentBackend() });
  try {
    const help = await service.handleChannelMessage(message("1", "/help"));
    assert.doesNotMatch(help.text, /\/compact/);
    assert.doesNotMatch(help.text, /\/provider/);

    const unsupported = await service.handleChannelMessage(message("2", "/compact"));
    assert.match(unsupported.text, /不支持/);

    const reply = await service.handleChannelMessage(message("3", "hello"));
    assert.equal(reply.text, "fake-ok");
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
