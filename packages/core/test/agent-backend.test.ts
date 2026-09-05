import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BackendError,
  BaseAgentBackend,
  BaseUserAgentRuntime,
  CoreService,
  FileDeliveryService,
  IdentityService,
  PiAgentBackend,
  PiConfigService,
  PiService,
  UserSpace,
  runBasicBackendConformance,
} from "../src/index.js";
import type {
  AgentBackendCapabilities,
  ChatReply,
  DirectShellResult,
  ProviderManagement,
} from "../src/index.js";

class FakeAgentBackend extends BaseAgentBackend {
  readonly id = "fake";
  readonly openedScopes: Array<{ kind: "direct" | "group" | "thread"; id: string } | undefined> = [];
  readonly shellCalls: Array<{ command: string; excludeFromContext: boolean }> = [];
  private runtimes = new Map<string, FakeUserRuntime>();
  readonly capabilities: AgentBackendCapabilities = {
    sessions: {
      persistent: false,
      newSession: false,
      naming: false,
      statistics: false,
      resume: false,
      tree: false,
      fork: false,
      import: false,
      export: [],
    },
    conversation: { streaming: false, abort: false, compaction: false, images: false, directShell: true },
    models: { selection: false, persistentDefault: false, thinking: false, scopedModels: false },
    authentication: [],
    settings: false,
    resources: { promptTemplates: false, skills: false, extensionCommands: false, reload: false },
  };

  async openUserRuntime(input: { userId: string; conversationScope?: { kind: "direct" | "group" | "thread"; id: string } }) {
    this.openedScopes.push(input.conversationScope);
    const key = input.conversationScope ? `${input.userId}:${input.conversationScope.kind}:${input.conversationScope.id}` : input.userId;
    const current = this.runtimes.get(key);
    if (current) return current;
    const runtime = new FakeUserRuntime(input.userId, this.id, this.capabilities, this.shellCalls, input.conversationScope);
    this.runtimes.set(key, runtime);
    return runtime;
  }

  async shutdown() {
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.dispose()));
    this.runtimes.clear();
  }
}

class FakeUserRuntime extends BaseUserAgentRuntime {
  constructor(
    userId: string,
    backendId: string,
    capabilities: AgentBackendCapabilities,
    private readonly shellCalls: Array<{ command: string; excludeFromContext: boolean }>,
    conversationScope?: { kind: "direct" | "group" | "thread"; id: string },
  ) {
    super(userId, backendId, capabilities, conversationScope);
  }

  async chat(): Promise<ChatReply> {
    return {
      text: "fake-ok",
      aborted: false,
      generatedAssistant: true,
      model: { provider: "fake", id: "fake" },
      context: undefined,
    };
  }

  async executeShell(command: string, excludeFromContext: boolean): Promise<DirectShellResult> {
    this.shellCalls.push({ command, excludeFromContext });
    return { command, output: `output:${command}`, exitCode: 0, cancelled: false, truncated: false, excludeFromContext };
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
    "same-user-runtime",
    "conversation-scope",
    "cross-user-runtime",
    "unsupported-error",
    "idempotent-runtime-dispose",
    "invalidated-runtime-guard",
    "shutdown-invalidates-runtime",
    "idempotent-shutdown",
  ]);
});

const noProviders: ProviderManagement = {
  id: "none",
  capabilities: { list: false, customProviders: false, builtInOverrides: false, discovery: false },
  async list() { return []; },
  async get() { return undefined; },
  async prepareAuto() { throw new Error("unsupported"); },
  async chooseProtocol() { throw new Error("unsupported"); },
  async commit() { throw new Error("unsupported"); },
  cancel() { return false; },
  async remove() { return false; },
  async reset() { return false; },
};

const noGlobalModels = { async listGlobalModels() { return []; } };

test("CoreService uses injected ports and capability-driven command guards", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-backend-test-"));
  const userSpace = new UserSpace(dataDir);
  const backend = new FakeAgentBackend();
  const service = new CoreService({
    userSpace,
    identity: new IdentityService(join(dataDir, "users.json")),
    fileDelivery: new FileDeliveryService(userSpace),
    backend,
    provider: noProviders,
    globalModels: noGlobalModels,
  });
  try {
    const help = await service.handleChannelMessage(message("1", "/help"));
    assert.doesNotMatch(help.text, /\/compact/);
    assert.doesNotMatch(help.text, /\/provider/);

    const unsupported = await service.handleChannelMessage(message("2", "/compact"));
    assert.match(unsupported.text, /不支持/);

    const visibleShell = await service.handleChannelMessage(message("shell-1", "!echo visible"));
    assert.match(visibleShell.text, /output:echo visible/);
    const hiddenShell = await service.handleChannelMessage(message("shell-2", "!!echo hidden"));
    assert.match(hiddenShell.title ?? "", /不进入模型上下文/);
    assert.deepEqual(backend.shellCalls, [
      { command: "echo visible", excludeFromContext: false },
      { command: "echo hidden", excludeFromContext: true },
    ]);

    const reply = await service.handleChannelMessage({
      ...message("3", "hello"),
      conversationScope: { kind: "thread", id: "thread-a" },
    });
    assert.equal(reply.text, "fake-ok");
    assert.deepEqual(backend.openedScopes.at(-1), { kind: "thread", id: "thread-a" });

    const user = await service.identity.resolveOrCreate("local", "backend-test");
    await service.identity.setStatus(user.userId, "disabled");
    const disabled = await service.handleChannelMessage(message("4", "must-not-run"));
    assert.match(disabled.text, /已被管理员禁用/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("CoreService returns the Backend message without logging local stacks by default", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-error-test-"));
  const userSpace = new UserSpace(dataDir);
  const backend = new FakeAgentBackend();
  const originalChat = FakeUserRuntime.prototype.chat;
  const originalError = console.error;
  const logs: string[] = [];
  const providerMessage = '400: {"code":"1214","message":"角色信息不正确"}';
  FakeUserRuntime.prototype.chat = async () => {
    throw new BackendError("backend.request_rejected", providerMessage, {
      cause: new Error("local wrapper stack must stay hidden"),
    });
  };
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  const service = new CoreService({
    userSpace,
    identity: new IdentityService(join(dataDir, "users.json")),
    fileDelivery: new FileDeliveryService(userSpace),
    backend,
    provider: noProviders,
    globalModels: noGlobalModels,
  });
  try {
    const reply = await service.handleChannelMessage(message("error", "hello"));
    assert.equal(reply.text, providerMessage);
    assert.match(logs.join("\n"), /code=backend\.request_rejected/);
    assert.match(logs.join("\n"), /角色信息不正确/);
    assert.doesNotMatch(logs.join("\n"), /local wrapper stack|BackendError|at /);
  } finally {
    FakeUserRuntime.prototype.chat = originalChat;
    console.error = originalError;
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("conversation scopes isolate runtime handles and session directories", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-scope-test-"));
  const userSpace = new UserSpace(dataDir);
  const backend = new PiAgentBackend(userSpace, new PiConfigService(userSpace), new FileDeliveryService(userSpace));
  try {
    const userId = "u_scope";
    const common = { userId, workspaceDir: userSpace.workspace(userId), agentDir: userSpace.agentDir(userId) };
    const direct = await backend.openUserRuntime({ ...common, conversationScope: { kind: "direct", id: "chat-secret-id" } });
    const same = await backend.openUserRuntime({ ...common, conversationScope: { kind: "direct", id: "chat-secret-id" } });
    const group = await backend.openUserRuntime({ ...common, conversationScope: { kind: "group", id: "chat-secret-id" } });
    assert.equal(direct, same);
    assert.notEqual(direct, group);
    assert.deepEqual(direct.conversationScope, { kind: "direct", id: "chat-secret-id" });
    const directDir = userSpace.sessionsDir(userId, direct.conversationScope);
    const groupDir = userSpace.sessionsDir(userId, group.conversationScope);
    assert.notEqual(directDir, groupDir);
    assert.doesNotMatch(directDir, /chat-secret-id/);
    const active = await backend.listActiveRuntimes();
    assert.equal(active.filter((item) => item.userId === userId).length, 2);
    await direct.invalidate();
    assert.equal(await backend.listActiveRuntimes().then((items) => items.filter((item) => item.userId === userId && item.cached).length), 0);
    assert.equal(await backend.openUserRuntime({ ...common, conversationScope: { kind: "direct", id: "chat-secret-id" } }), direct);
    assert.equal(await backend.invalidateUser(userId), true);
    await assert.rejects(async () => direct.listModels(), (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime.invalidated");
    await assert.rejects(async () => group.listModels(), (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime.invalidated");
  } finally {
    await backend.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("PiAgentBackend rejects per-user queue overflow with operation.busy", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-pi-queue-test-"));
  const userSpace = new UserSpace(dataDir);
  const backend = new PiAgentBackend(userSpace, new PiConfigService(userSpace), new FileDeliveryService(userSpace), { maxPendingOperationsPerUser: 1 });
  try {
    const userId = "u_queue";
    await userSpace.ensureHome(userId);
    const runtime = await backend.openUserRuntime({ userId, workspaceDir: userSpace.workspace(userId), agentDir: userSpace.agentDir(userId) });
    const first = runtime.listLoginMethods();
    await assert.rejects(runtime.listLoginMethods(), (error: unknown) => error instanceof Error && "code" in error && error.code === "operation.busy");
    await first;
  } finally {
    await backend.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("PiService remains the default pi composition root", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-pi-service-test-"));
  const service = new PiService({ dataDir, backend: new FakeAgentBackend() });
  try {
    const help = await service.handleChannelMessage(message("pi-1", "/help"));
    assert.match(help.text, /\/provider/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
