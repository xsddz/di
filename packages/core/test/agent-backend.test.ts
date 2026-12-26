import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  treeEntryLabel,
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
    const output = command.includes("ansi-fence")
      ? "\u001b[32mgreen\u001b[0m\n```js\nconsole.log(1)\n```"
      : `output:${command}`;
    return { command, output, exitCode: 0, cancelled: false, truncated: false, excludeFromContext };
  }
}

function message(id: string, text: string) {
  return {
    id,
    platform: "local",
    channelInstanceId: "test",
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
  async cancel() { return false; },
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
    // Direct shell is advertised in /help; /admin is hidden for non-admin users
    assert.match(help.text, /! \/ !!/);
    assert.match(help.fallbackText ?? "", /!command/);
    assert.match(help.fallbackText ?? "", /!!command/);
    assert.doesNotMatch(help.text, /\/admin/);

    // /login and /logout alias cleanly to /provider auth and /provider logout (respecting backend capability)
    const loginUnsupported = await service.handleChannelMessage(message("1-login", "/login"));
    assert.match(loginUnsupported.text, /不支持 \/login/);
    const logoutUnsupported = await service.handleChannelMessage(message("1-logout", "/logout"));
    assert.match(logoutUnsupported.text, /不支持 \/logout/);

    const unsupported = await service.handleChannelMessage(message("2", "/compact"));
    assert.match(unsupported.text, /不支持/);

    // Granting admin makes /admin visible in /help and wraps /admin output in fenced code blocks
    const localUser = (await service.identity.resolveIdentityOrCreate("local", "test", "backend-test")).user;
    await service.identity.setAdmin(localUser.userId, true);
    const adminHelp = await service.handleChannelMessage(message("1-admin", "/help"));
    assert.match(adminHelp.text, /\/admin/);
    const adminUsers = await service.handleChannelMessage(message("1-admin-list", "/admin user list"));
    assert.match(adminUsers.text, /^```text\n[\s\S]+\n```$/);
    assert.ok(adminUsers.fallbackText && !adminUsers.fallbackText.includes("```"));
    await service.identity.setAdmin(localUser.userId, false);

    const visibleShell = await service.handleChannelMessage(message("shell-1", "!echo visible"));
    assert.equal(visibleShell.text, "```text\n$ echo visible\noutput:echo visible\n```");
    assert.equal(visibleShell.fallbackText, "output:echo visible");
    assert.doesNotMatch(visibleShell.text, /命令执行完成/);
    assert.equal(visibleShell.status?.state, "success");
    assert.equal(visibleShell.status?.detail, undefined);
    const hiddenShell = await service.handleChannelMessage(message("shell-2", "!!echo hidden"));
    assert.match(hiddenShell.title ?? "", /不进入模型上下文/);
    assert.equal(hiddenShell.status?.detail, "仅展示");
    const fencedShell = await service.handleChannelMessage(message("shell-3", "!ansi-fence"));
    assert.doesNotMatch(fencedShell.text, /\u001b/);
    assert.match(fencedShell.text, /^````text\n\$ ansi-fence\ngreen\n```js\nconsole\.log\(1\)\n```\n````$/);
    assert.deepEqual(backend.shellCalls, [
      { command: "echo visible", excludeFromContext: false },
      { command: "echo hidden", excludeFromContext: true },
      { command: "ansi-fence", excludeFromContext: false },
    ]);

    const reply = await service.handleChannelMessage({
      ...message("3", "hello"),
      conversationScope: { kind: "thread", id: "thread-a" },
    });
    assert.equal(reply.text, "fake-ok");
    assert.deepEqual(backend.openedScopes.at(-1), { kind: "thread", id: "thread-a" });

    const user = (await service.identity.resolveIdentityOrCreate("local", "test", "backend-test")).user;
    await service.identity.setStatus(user.userId, "disabled");
    const disabled = await service.handleChannelMessage(message("4", "must-not-run"));
    assert.match(disabled.text, /已被管理员禁用/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Feishu application instances initialize isolated application-local accounts", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-feishu-accounts-test-"));
  const userSpace = new UserSpace(dataDir);
  const backend = new FakeAgentBackend();
  const identity = new IdentityService(join(dataDir, "users.json"));
  const service = new CoreService({
    userSpace,
    identity,
    fileDelivery: new FileDeliveryService(userSpace),
    backend,
    provider: noProviders,
    globalModels: noGlobalModels,
  });
  const feishu = (instance: string, sender: string, text: string) => ({
    id: `${instance}-${sender}-${text}`,
    platform: "feishu",
    channelInstanceId: instance,
    platformUserId: sender,
    displayName: sender,
    type: "text" as const,
    text,
    timestamp: Date.now(),
  });
  try {
    const welcome = await service.handleChannelMessage(feishu("finance", "ou_same", "hello"));
    assert.match(welcome.text, /\/init 账号名称/);
    const before = await identity.resolveIdentityOrCreate("feishu", "finance", "ou_same");
    await assert.rejects(access(userSpace.home(before.user.userId)));

    const initialized = await service.handleChannelMessage(feishu("finance", "ou_same", "/init alice"));
    assert.match(initialized.text, /alice.*已创建/);
    await access(userSpace.home(before.user.userId));
    const reinit = await service.handleChannelMessage(feishu("finance", "ou_same", "/init bob"));
    assert.equal(reinit.title, "账号已初始化");
    assert.match(reinit.text, /alice.*无需重复执行 \/init/);
    const reply = await service.handleChannelMessage(feishu("finance", "ou_same", "hello"));
    assert.equal(reply.text, "fake-ok");

    const otherApp = await service.handleChannelMessage(feishu("research", "ou_same", "/init alice"));
    assert.match(otherApp.text, /alice.*已创建/);
    const financeIdentity = await identity.resolveIdentityOrCreate("feishu", "finance", "ou_same");
    const researchIdentity = await identity.resolveIdentityOrCreate("feishu", "research", "ou_same");
    assert.notEqual(financeIdentity.user.userId, researchIdentity.user.userId);

    const duplicate = await service.handleChannelMessage(feishu("finance", "ou_other", "/init ALICE"));
    assert.match(duplicate.text, /已被当前应用中的其他用户使用/);
    assert.equal((await identity.resolveIdentityOrCreate("feishu", "finance", "ou_other")).identity.accountName, undefined);

    const concurrent = await Promise.all([
      identity.initializeAccount("feishu", "finance", "ou_race_a", "shared-name").then(() => "ok", (error: Error) => error.message),
      identity.initializeAccount("feishu", "finance", "ou_race_b", "SHARED-NAME").then(() => "ok", (error: Error) => error.message),
    ]);
    assert.equal(concurrent.filter((result) => result === "ok").length, 1);
    assert.equal(concurrent.filter((result) => /已被当前应用/.test(result)).length, 1);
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
    assert.match(help.text, /! \/ !!/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("CommandService routes /login and /logout aliases to /provider auth and logout", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-login-alias-test-"));
  const service = new PiService({ dataDir, sessionMode: "memory" });
  try {
    const loginReply = await service.handleChannelMessage(message("alias-1", "/login"));
    assert.equal(loginReply.title, "供应商认证");
    assert.equal(loginReply.interaction?.type, "picker");
    assert.equal(loginReply.interaction?.action, "provider.auth.select");

    const logoutReply = await service.handleChannelMessage(message("alias-2", "/logout"));
    assert.equal(logoutReply.title, "退出登录");
    assert.match(logoutReply.text, /没有.*用户凭据/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("CommandService supports /model fuzzy filter, chat-first sorting, quick-default actions, and /settings action buttons", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-model-actions-test-"));
  const service = new PiService({ dataDir, sessionMode: "memory" });
  try {
    await service.admin.setCustomProvider({
      id: "gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai-completions",
      models: [
        { id: "gemini-tts-preview" },
        { id: "gpt-image-2" },
        { id: "gpt-6-luna" },
        { id: "gpt-5-mini" },
        { id: "claude-sonnet-4-5" },
      ],
    });
    await service.admin.setApiKey("gw", "sk-test");
    await service.admin.setDefaultModel("gw/claude-sonnet-4-5");

    // 1. /model sorts chat models ahead of tts/image models
    const picker = await service.handleChannelMessage(message("m-1", "/model"));
    assert.equal(picker.interaction?.type, "picker");
    const values = picker.interaction.options.map((o) => o.value);
    assert.ok(values.indexOf("gw/gpt-6-luna") < values.indexOf("gw/gemini-tts-preview"));
    assert.ok(values.indexOf("gw/claude-sonnet-4-5") < values.indexOf("gw/gpt-image-2"));

    // 2. Multi-match fuzzy query returns filtered picker
    const filtered = await service.handleChannelMessage(message("m-2", "/model gpt"));
    assert.match(filtered.title ?? "", /筛选：gpt/);
    assert.equal(filtered.interaction?.type, "picker");
    assert.equal(filtered.interaction.options.length, 3);

    // 3. Unique fuzzy match switches in-place on the same picker and reveals subtle Set-Default action
    const switched = await service.handleChannelMessage(message("m-3", "/model luna"));
    assert.equal(switched.title, "切换模型 · 已切换");
    assert.equal(switched.interaction?.type, "picker");
    assert.equal(switched.interaction.selectedValue, "gw/gpt-6-luna");
    assert.deepEqual(
      switched.interaction.actions?.map((b) => ({ action: b.action, disabled: b.disabled })),
      [{ action: "model.select.default", disabled: undefined }],
    );

    // 4. Clicking Set-Default persists default, keeps picker in place, and disables the Set-Default button
    const persisted = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "model.select.default",
      value: "gw/gpt-6-luna",
    });
    assert.equal(persisted.title, "切换模型 · 已设为默认");
    assert.match(persisted.fallbackText ?? "", /已保存为个人默认模型/);
    assert.equal(persisted.interaction?.type, "picker");
    assert.equal(persisted.interaction.selectedValue, "gw/gpt-6-luna");
    assert.equal(persisted.interaction.actions?.[0]?.disabled, true);

    const reopened = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "model.picker",
      value: "open",
    });
    assert.equal(reopened.interaction?.type, "picker");
    assert.equal(reopened.interaction.selectedValue, "gw/gpt-6-luna");

    // 5. /settings exposes native TogglesInteraction with positive allow-images phrasing
    const settingsReply = await service.handleChannelMessage(message("s-1", "/settings"));
    assert.equal(settingsReply.interaction?.type, "toggles");
    assert.equal(settingsReply.interaction.items.length, 4);
    assert.ok(settingsReply.interaction.items.every((item) => item.action === "settings.toggle"));
    const imagesToggle = settingsReply.interaction.items.find((item) => item.label === "允许发送图片给模型");
    assert.ok(imagesToggle);
    assert.equal(imagesToggle.checked, true);
    assert.equal(imagesToggle.checkedValue, "blockImages|off");
    assert.equal(imagesToggle.uncheckedValue, "blockImages|on");
    const toggledOff = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "settings.toggle",
      value: imagesToggle.uncheckedValue,
    });
    assert.equal(toggledOff.interaction?.type, "toggles");
    assert.equal(
      toggledOff.interaction.items.find((item) => item.label === "允许发送图片给模型")?.checked,
      false,
    );
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("CommandService upgrades /scoped-models, /export, /import, and /provider interactions to button-driven flows", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-v019-interactions-test-"));
  const service = new PiService({ dataDir });
  try {
    await service.admin.setCustomProvider({
      id: "gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai-completions",
      models: [{ id: "gpt-6-luna" }, { id: "claude-sonnet-4-5" }],
    });
    await service.admin.setApiKey("gw", "sk-test");
    await service.admin.setDefaultModel("gw/gpt-6-luna");

    // 1. /scoped-models uses native multi_picker and saves batch selections atomically with locked snapshot
    const scoped = await service.handleChannelMessage(message("sc-1", "/scoped-models"));
    assert.equal(scoped.interaction?.type, "multi_picker");
    assert.equal(scoped.interaction.action, "models.scope.save");
    assert.deepEqual(scoped.interaction.selectedValues, ["gw/gpt-6-luna", "gw/claude-sonnet-4-5"]);
    assert.deepEqual(scoped.interaction.actions?.map((a) => a.value), ["__reset_save__"]);

    const batchSaved = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "models.scope.save",
      value: JSON.stringify(["gw/claude-sonnet-4-5"]),
    });
    assert.equal(batchSaved.interaction?.type, "multi_picker");
    assert.equal(batchSaved.interaction.disabled, true);
    assert.deepEqual(batchSaved.interaction.selectedValues, ["gw/claude-sonnet-4-5"]);
    const resetAll = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "models.scope.toggle",
      value: "__reset_save__",
    });
    assert.equal(resetAll.interaction?.type, "multi_picker");
    assert.equal(resetAll.interaction.disabled, true);
    assert.equal(resetAll.interaction.selectedValues.length, 2);

    // 2. Empty session /export declines gently (no raw English error); after activity, /export + /import work cleanly
    const emptyExportHtml = await service.handleChannelMessage(message("exp-empty", "/export"));
    assert.equal(emptyExportHtml.title, "暂无法导出");
    assert.doesNotMatch(emptyExportHtml.text, /Nothing to export/i);
    const badExtExport = await service.handleChannelMessage(message("exp-bad", "/export exports/check.txt"));
    assert.equal(badExtExport.title, "导出会话");
    assert.match(badExtExport.text, /\.html/);
    await service.handleChannelMessage(message("seed-entry", "!echo seed-for-export"));

    const exported = await service.handleChannelMessage(message("exp-1", "/export exports/check.jsonl"));
    assert.equal(exported.title, "会话已导出");
    assert.equal(exported.interaction?.type, "confirmation");
    assert.equal(exported.interaction.confirmAction, "file.delivery.confirm");
    assert.equal(exported.interaction.confirmLabel, "发送到聊天");
    const delivered = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "file.delivery.confirm",
      value: exported.interaction.token,
    });
    assert.equal(delivered.attachments?.length, 1);
    assert.equal(delivered.attachments?.[0]?.name, "check.jsonl");
    assert.equal(delivered.interaction?.type, "confirmation");
    assert.equal(delivered.interaction.disabled, true);
    assert.equal(delivered.interaction.confirmLabel, "已发送");

    // 3. /import returns a user-bound single-use confirmation token
    const importPrompt = await service.handleChannelMessage(message("imp-1", "/import exports/check.jsonl"));
    assert.equal(importPrompt.title, "确认导入会话");
    assert.equal(importPrompt.interaction?.type, "confirmation");
    assert.equal(importPrompt.interaction.confirmAction, "session.import.confirm");
    assert.match(importPrompt.fallbackText ?? "", /\/import exports\/check\.jsonl --confirm/);
    const importToken = importPrompt.interaction.token;

    // Different user cannot consume the token
    const wrongUser = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "other-user",
      action: "session.import.confirm",
      value: importToken,
    });
    assert.match(wrongUser.text, /不存在或已过期/);

    // Original user confirms successfully; replay is rejected
    const imported = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "session.import.confirm",
      value: importToken,
    });
    assert.equal(imported.title, "会话已导入");
    assert.equal(imported.interaction?.type, "confirmation");
    assert.equal(imported.interaction.disabled, true);
    const replayed = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "session.import.confirm",
      value: importToken,
    });
    assert.match(replayed.text, /不存在或已过期/);

    // 4. /provider uses item_list with global read-only badge, per-row actions, addPicker, and inline remove
    const providers = await service.handleChannelMessage(message("pr-1", "/provider"));
    assert.equal(providers.interaction?.type, "item_list");
    assert.ok(providers.interaction.items.some((item) => item.title === "gw" && item.badge === "全局" && !item.actions));
    assert.equal(providers.interaction.addPicker?.action, "provider.auth.select");

    const user = (await service.identity.resolveIdentityOrCreate("local", "test", "backend-test")).user;
    const prepared = await service.provider.prepareAuto(user.userId, "add", "my-custom", "https://api.example.com/v1", ["m1"]);
    const draft = prepared.kind === "protocol-choice"
      ? await service.provider.chooseProtocol(user.userId, prepared.token, "openai-completions")
      : prepared;
    await service.provider.commit(user.userId, draft.token);

    const providersWithCustom = await service.handleChannelMessage(message("pr-custom", "/provider"));
    assert.equal(providersWithCustom.interaction?.type, "item_list");
    const customRow = providersWithCustom.interaction.items.find((item) => item.title === "my-custom");
    assert.ok(customRow);
    assert.ok(customRow.actions?.some((btn) => btn.action === "provider.remove.inline" && btn.confirm));

    // Inline remove refreshes the item_list card in-place
    const removedInline = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "provider.remove.inline",
      value: "my-custom",
    });
    assert.equal(removedInline.interaction?.type, "item_list");
    assert.match(removedInline.title ?? "", /已删除 my-custom/);
    assert.equal(await service.provider.get(user.userId, "my-custom"), undefined);

    // Group scope disables login & addPicker proactively with DM-only reason
    const groupProviders = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "backend-test",
      conversationScope: { kind: "group", id: "bot1\0oc_grp" },
      text: "/init grpuser",
    });
    assert.equal(groupProviders.title, "初始化完成");
    const groupList = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "backend-test",
      conversationScope: { kind: "group", id: "bot1\0oc_grp" },
      text: "/provider",
    });
    assert.equal(groupList.interaction?.type, "item_list");
    assert.equal(groupList.interaction.addPicker?.disabled, true);
    assert.match(groupList.interaction.addPicker?.disabledReason ?? "", /私聊/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("treeEntryLabel formats bashExecution, tool calls, tool results, and images without falling back to 无文本", () => {
  const base = { id: "e1", parentId: null, timestamp: "2026-12-19T00:00:00.000Z" };
  assert.equal(
    treeEntryLabel({
      ...base,
      type: "message",
      message: {
        role: "bashExecution",
        command: "ls -a ~",
        output: ".",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        timestamp: 1,
      },
    } as Parameters<typeof treeEntryLabel>[0]),
    "命令：$ ls -a ~",
  );
  assert.equal(
    treeEntryLabel({
      ...base,
      type: "message",
      message: {
        role: "bashExecution",
        command: "pwd",
        output: "/tmp",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        excludeFromContext: true,
        timestamp: 2,
      },
    } as Parameters<typeof treeEntryLabel>[0]),
    "命令：$ pwd（仅展示）",
  );
  assert.equal(
    treeEntryLabel({
      ...base,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
      },
    } as Parameters<typeof treeEntryLabel>[0]),
    "助手调用：bash",
  );
  assert.equal(
    treeEntryLabel({
      ...base,
      type: "message",
      message: {
        role: "toolResult",
        toolName: "read",
        content: [{ type: "text", text: "README content" }],
      },
    } as Parameters<typeof treeEntryLabel>[0]),
    "工具结果（read）：README content",
  );
  assert.equal(
    treeEntryLabel({
      ...base,
      type: "message",
      message: {
        role: "user",
        content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      },
    } as Parameters<typeof treeEntryLabel>[0]),
    "用户：[图片]",
  );
});

test("IdentityService.resolveUserReference and CoreService.executeAsk enforce strict user, model, and thinking resolution", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-execute-ask-test-"));
  const service = new PiService({ dataDir });
  try {
    await service.admin.setCustomProvider({
      id: "gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai-completions",
      models: [
        { id: "gpt-6-luna", reasoning: false },
        { id: "gpt-5-mini", reasoning: false },
        { id: "claude-sonnet-4-5", reasoning: true },
      ],
    });
    await service.admin.setApiKey("gw", "sk-test");
    await service.admin.setDefaultModel("gw/gpt-6-luna");

    const alice = (await service.identity.initializeAccount("feishu", "finance", "ou_a", "alice")).user;
    const alice2 = (await service.identity.initializeAccount("feishu", "ops", "ou_b", "alice")).user;
    await service.identity.setOsUser(alice.userId, {
      username: "alice_fin",
      uid: 2001,
      gid: 2001,
      homeDir: "/home/alice_fin",
      managed: false,
    });

    assert.equal((await service.identity.resolveUserReference(alice.userId)).userId, alice.userId);
    assert.equal((await service.identity.resolveUserReference("alice_fin")).userId, alice.userId);
    assert.equal((await service.identity.resolveUserReference("feishu:ops:ou_b")).userId, alice2.userId);
    assert.equal((await service.identity.resolveUserReference("finance:alice")).userId, alice.userId);
    await assert.rejects(() => service.identity.resolveUserReference("alice"), /在多个实例中重名/);

    const terminalUser = await service.identity.createUserWithOsBinding({
      username: "bob_cli",
      uid: 2002,
      gid: 2002,
      homeDir: "/home/bob_cli",
      managed: false,
    });
    assert.equal((await service.identity.findUserByOsUid(2002))?.userId, terminalUser.userId);
    assert.equal((await service.identity.resolveUserReference("bob_cli")).userId, terminalUser.userId);

    // Ambiguous --model fails strictly instead of silently falling back to default model
    const localUser = await service.getLocalUser();
    await assert.rejects(
      () => service.executeAsk({ user: localUser, text: "/session", model: "gpt", ephemeral: true }),
      /匹配到多个模型[\s\S]*gw\/gpt-6-luna[\s\S]*gw\/gpt-5-mini/,
    );

    // Invalid --thinking fails strictly instead of silently proceeding
    await assert.rejects(
      () => service.executeAsk({ user: localUser, text: "/session", model: "gw/claude-sonnet-4-5", thinking: "ultra", ephemeral: true }),
      /可用/,
    );

    // Valid exact --model + --thinking succeeds cleanly without persisting default model
    const ok = await service.executeAsk({
      user: localUser,
      text: "/session",
      model: "gw/claude-sonnet-4-5",
      thinking: "high",
      ephemeral: true,
    });
    assert.equal(ok.title, "当前会话");
    assert.match(ok.status?.detail ?? "", /内存会话/);
    assert.match(ok.text, /gw\/claude-sonnet-4-5/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("v0.1.12 holistic UX: static /init & /help, compact /session, item_list /provider, and chat.abort", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-v0112-ux-test-"));
  const service = new PiService({ dataDir, sessionMode: "memory" });
  try {
    await service.admin.setCustomProvider({
      id: "gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai-completions",
      models: [{ id: "gpt-6-luna" }],
    });
    await service.admin.setApiKey("gw", "sk-test");
    await service.admin.setDefaultModel("gw/gpt-6-luna");

    // 1. /init shows current default model as a clean static reading card (no extra buttons)
    const initReply = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "ou_newbie",
      displayName: "Newbie",
      text: "/init newbie",
    });
    assert.equal(initReply.title, "初始化完成");
    assert.match(initReply.text, /newbie.*已创建/);
    assert.match(initReply.text, /gw\/gpt-6-luna/);
    assert.equal(initReply.interaction, undefined);

    // 2. /help renders all commands flat in 3 compact groups without extra buttons
    const helpReply = await service.handleChannelMessage({
      type: "interaction",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "ou_newbie",
      action: "command.help",
      value: "open",
    });
    assert.equal(helpReply.title, "全部命令");
    assert.match(helpReply.text, /对话历史节点/);
    assert.doesNotMatch(helpReply.text, /--confirm/);
    assert.equal(helpReply.interaction, undefined);

    // 3. /session shows compact key metrics and session footer
    const sessionReply = await service.handleChannelMessage({
      type: "interaction",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "ou_newbie",
      action: "session.info",
      value: "open",
    });
    assert.equal(sessionReply.title, "当前会话");
    assert.match(sessionReply.text, /模型：`gw\/gpt-6-luna`/);

    // 4. /provider renders global read-only badge + bottom addPicker instead of detached footer buttons
    const providerReply = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "ou_newbie",
      text: "/provider",
    });
    assert.equal(providerReply.interaction?.type, "item_list");
    assert.ok(providerReply.interaction.items.some((item) => item.title === "gw" && item.badge === "全局"));
    assert.equal(providerReply.interaction.addPicker?.action, "provider.auth.select");

    // 5. Idle chat.abort returns clean non-suppressed message
    const abortIdle = await service.handleChannelMessage({
      type: "interaction",
      platform: "feishu",
      channelInstanceId: "bot1",
      platformUserId: "ou_newbie",
      action: "chat.abort",
      value: "abort",
    });
    assert.equal(abortIdle.title, "中止请求");
    assert.equal(abortIdle.suppressUpdate, undefined);
    assert.match(abortIdle.text, /当前没有正在生成或等待中的请求/);
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("v0.1.13 command hardening: filtered /scoped-models merge, global /provider dedup, /import picker & error sanitization, /clone & /thinking empty guards", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-v0113-hardening-test-"));
  const service = new PiService({ dataDir });
  try {
    // 1. No models configured yet: /thinking & /scoped-models return gentle cards (not red errors)
    const noModelThinking = await service.handleChannelMessage(message("nm-think", "/thinking"));
    assert.equal(noModelThinking.title, "思考等级");
    assert.match(noModelThinking.text, /没有可用模型/);
    const noModelScoped = await service.handleChannelMessage(message("nm-scoped", "/scoped-models"));
    assert.equal(noModelScoped.title, "常用模型");
    assert.equal(noModelScoped.interaction, undefined);

    // 2. Empty session /import without files returns gentle info card (no raw English or --confirm leak)
    const emptyImport = await service.handleChannelMessage(message("empty-imp", "/import"));
    assert.equal(emptyImport.title, "导入会话");
    assert.doesNotMatch(emptyImport.text, /--confirm/);

    // Configure global custom provider with 3 models
    await service.admin.setCustomProvider({
      id: "gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai-completions",
      models: [{ id: "gpt-6-luna" }, { id: "gpt-5-mini" }, { id: "claude-sonnet-4-5" }],
    });
    await service.admin.setApiKey("gw", "sk-test");
    await service.admin.setDefaultModel("gw/claude-sonnet-4-5");

    // Empty session /clone with model configured returns gentle info card (not red error)
    const emptyClone = await service.handleChannelMessage(message("empty-clone", "/clone"));
    assert.equal(emptyClone.title, "克隆会话");
    assert.match(emptyClone.text, /还没有可克隆的内容|尚未完成首轮对话/);

    // 3. /provider excludes global custom provider 'gw' from addPicker so it doesn't duplicate
    const providerList = await service.handleChannelMessage(message("pr-dedup", "/provider"));
    assert.equal(providerList.interaction?.type, "item_list");
    assert.ok(providerList.interaction.items.some((item) => item.title === "gw" && item.badge === "全局"));
    assert.equal(providerList.interaction.addPicker?.options.some((opt) => opt.value === "gw"), false);

    // 4. Filtered /scoped-models save preserves enabled models outside the keyword filter
    const filteredScoped = await service.handleChannelMessage(message("sc-filt", "/scoped-models gpt"));
    assert.equal(filteredScoped.interaction?.type, "multi_picker");
    assert.equal(filteredScoped.interaction.options.length, 2);
    const savedFiltered = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "models.scope.save",
      value: JSON.stringify(["gw/gpt-6-luna"]),
    });
    assert.equal(savedFiltered.interaction?.type, "multi_picker");
    assert.equal(savedFiltered.interaction.disabled, true);
    // claude-sonnet-4-5 (outside "gpt" filter) MUST still be enabled while gpt-5-mini was unchecked!
    assert.deepEqual(
      savedFiltered.interaction.selectedValues.sort(),
      ["gw/claude-sonnet-4-5", "gw/gpt-6-luna"],
    );

    // 5. /import without args discovers workspace .jsonl files as a picker; corrupt .jsonl never leaks host paths
    const user = (await service.identity.resolveIdentityOrCreate("local", "test", "backend-test")).user;
    const exportsDir = join(service.userSpace.workspace(user.userId), "exports");
    await mkdir(exportsDir, { recursive: true });
    await writeFile(join(exportsDir, "broken.jsonl"), "not-a-valid-session-json\n", "utf-8");

    const importPicker = await service.handleChannelMessage(message("imp-pick", "/import"));
    assert.equal(importPicker.interaction?.type, "picker");
    assert.equal(importPicker.interaction.action, "session.import.select");
    assert.ok(importPicker.interaction.options.some((opt) => opt.value === "exports/broken.jsonl"));

    const corruptImport = await service.handleChannelMessage(message("imp-bad", "/import exports/broken.jsonl --confirm"));
    assert.equal(corruptImport.title, "命令执行失败");
    assert.match(corruptImport.text, /不是有效的会话 JSONL 文件/);
    assert.equal(corruptImport.text.includes(dataDir), false);

    // 6. Structured interaction rejects whitespace/flag injection and /import suffix filter ignores 100+ non-JSONL files
    const injectedModel = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "model.select",
      value: "gw/gpt-6-luna --default",
    });
    assert.equal(injectedModel.title, "操作失败");
    assert.match(injectedModel.text, /参数无效/);

    const injectedLogout = await service.handleChannelMessage({
      type: "interaction",
      platform: "local",
      channelInstanceId: "test",
      platformUserId: "backend-test",
      action: "provider.logout.select",
      value: "gw --confirm",
    });
    assert.equal(injectedLogout.title, "操作失败");
    assert.match(injectedLogout.text, /参数无效/);

    // Even with >105 newer non-JSONL files in workspace, /import still finds exports/broken.jsonl
    const noiseDir = join(service.userSpace.workspace(user.userId), "noise");
    await mkdir(noiseDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 105 }, (_, i) => writeFile(join(noiseDir, `f-${i}.txt`), "x", "utf-8")),
    );
    const importAfterNoise = await service.handleChannelMessage(message("imp-noise", "/import"));
    assert.equal(importAfterNoise.interaction?.type, "picker");
    assert.ok(importAfterNoise.interaction.options.some((opt) => opt.value === "exports/broken.jsonl"));
  } finally {
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
