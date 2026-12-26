import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BaseAgentBackend,
  BaseUserAgentRuntime,
  CoreService,
  FileDeliveryService,
  IdentityService,
  PiService,
  UserSpace,
} from "@di/core";
import type { AgentBackendCapabilities, ChatReply, ProviderManagement } from "@di/core";
import { LocalControlServer, tryAskViaLocalControl } from "../src/service/local-control.js";

class EchoUserBackend extends BaseAgentBackend {
  readonly id = "echo-user";
  readonly calls: Array<{ userId: string; text: string; ephemeral?: boolean }> = [];
  readonly capabilities: AgentBackendCapabilities = {
    sessions: {
      persistent: true,
      newSession: true,
      naming: false,
      statistics: false,
      resume: false,
      tree: false,
      fork: false,
      import: false,
      export: [],
    },
    conversation: { streaming: false, abort: false, compaction: false, images: false, directShell: false },
    models: { selection: false, persistentDefault: false, thinking: false, scopedModels: false },
    authentication: [],
    settings: false,
    resources: { promptTemplates: false, skills: false, extensionCommands: false, reload: false },
  };

  async openUserRuntime(input: { userId: string; ephemeral?: boolean }) {
    return new EchoUserRuntime(input.userId, this.id, this.capabilities, this.calls, input.ephemeral);
  }

  async shutdown() {}
}

class EchoUserRuntime extends BaseUserAgentRuntime {
  constructor(
    userId: string,
    backendId: string,
    capabilities: AgentBackendCapabilities,
    private readonly calls: Array<{ userId: string; text: string; ephemeral?: boolean }>,
    private readonly ephemeral?: boolean,
  ) {
    super(userId, backendId, capabilities);
  }

  async chat(text: string): Promise<ChatReply> {
    this.calls.push({ userId: this.userId, text, ephemeral: this.ephemeral });
    return {
      text: `ran-as:${this.userId}:${text}`,
      aborted: false,
      generatedAssistant: true,
      model: { provider: "mock", id: "mock" },
      context: undefined,
    };
  }
}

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

async function findJsonl(directory: string): Promise<string[]> {
  const found: string[] = [];
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.name.endsWith(".jsonl")) found.push(child);
    }
  }
  await visit(directory);
  return found;
}

test("LocalControlServer routes control-owner asks to default local user or requested --user targets", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-ipc-own-"));
  const userSpace = new UserSpace(dataDir);
  const identity = new IdentityService(join(dataDir, "users.json"));
  const backend = new EchoUserBackend();
  const service = new CoreService({
    userSpace,
    identity,
    fileDelivery: new FileDeliveryService(userSpace),
    backend,
    provider: noProviders,
    globalModels: { async listGlobalModels() { return []; } },
  });
  const server = new LocalControlServer({ dataDir, service, isolationMode: "none" });
  try {
    const feishuAlice = (await identity.initializeAccount("feishu", "abc", "ou_alice", "alice")).user;
    await identity.setOsUser(feishuAlice.userId, {
      username: "di_alice",
      uid: 3001,
      gid: 3001,
      homeDir: "/home/di_alice",
      managed: true,
    });
    await server.start();

    // Default ask uses local CLI user
    const localResult = await tryAskViaLocalControl({ dataDir, text: "hello-local" });
    assert.equal(localResult.handled, true);
    const localUser = await service.getLocalUser();
    assert.equal(localResult.message.text, `ran-as:${localUser.userId}:hello-local`);

    // Privileged control owner can target any user by accountName, Linux username, or channel identity
    for (const ref of ["alice", "di_alice", "feishu:abc:ou_alice", feishuAlice.userId]) {
      const targeted = await tryAskViaLocalControl({ dataDir, targetUser: ref, text: `hi-${ref}` });
      assert.equal(targeted.handled, true);
      assert.equal(targeted.message.text, `ran-as:${feishuAlice.userId}:hi-${ref}`);
    }
  } finally {
    await server.stop();
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LocalControlServer locks non-privileged Linux users to their own bound role, blocks impersonation, and revokes on disable", async () => {
  if (typeof process.getuid !== "function" || process.getuid() === 0) return;
  const myUid = process.getuid();
  const myGid = typeof process.getgid === "function" ? process.getgid() : myUid;
  const dataDir = await mkdtemp(join(tmpdir(), "di-ipc-usr-"));
  const userSpace = new UserSpace(dataDir);
  const identity = new IdentityService(join(dataDir, "users.json"));
  const backend = new EchoUserBackend();
  const service = new CoreService({
    userSpace,
    identity,
    fileDelivery: new FileDeliveryService(userSpace),
    backend,
    provider: noProviders,
    globalModels: { async listGlobalModels() { return []; } },
  });
  // Simulate control plane running under a distinct privileged ownerUid while current process is a normal Linux user
  const server = new LocalControlServer({
    dataDir,
    service,
    isolationMode: "os-user",
    ownerUid: myUid + 10_000,
    ownerGid: myGid,
  });
  try {
    const selfUser = (await identity.initializeAccount("feishu", "abc", "ou_self", "self-user")).user;
    const otherUser = (await identity.initializeAccount("feishu", "abc", "ou_other", "other-user")).user;
    await server.start();

    // Before binding current UID, local control refuses cleanly with actionable admin hint
    await assert.rejects(
      () => tryAskViaLocalControl({ dataDir, text: "unmapped" }),
      /尚未绑定到 DI 账号[\s\S]*di admin user (bind-os|add-os)/,
    );

    // Bind current UID -> syncTokens mints per-UID token
    await identity.setOsUser(selfUser.userId, {
      username: "self_linux",
      uid: myUid,
      gid: myGid,
      homeDir: userSpace.home(selfUser.userId),
      managed: false,
    });
    await server.syncTokens();

    // Runs strictly as selfUser
    const ok = await tryAskViaLocalControl({ dataDir, text: "whoami" });
    assert.equal(ok.handled, true);
    assert.equal(ok.message.text, `ran-as:${selfUser.userId}:whoami`);

    // Specifying own identity via --user is allowed
    const okSelf = await tryAskViaLocalControl({ dataDir, targetUser: "self-user", text: "still-me" });
    assert.equal(okSelf.handled, true);
    assert.equal(okSelf.message.text, `ran-as:${selfUser.userId}:still-me`);

    // Attempting to impersonate another user via --user is strictly blocked
    await assert.rejects(
      () => tryAskViaLocalControl({ dataDir, targetUser: otherUser.userId, text: "steal" }),
      /无权限：普通 Linux 用户只能以自身角色执行 di ask/,
    );
    await assert.rejects(
      () => tryAskViaLocalControl({ dataDir, targetUser: "other-user", text: "steal" }),
      /无权限：普通 Linux 用户只能以自身角色执行 di ask/,
    );

    // Disabling user revokes token immediately on syncTokens
    await identity.setStatus(selfUser.userId, "disabled");
    await server.syncTokens();
    await assert.rejects(
      () => tryAskViaLocalControl({ dataDir, text: "after-disable" }),
      /尚未绑定到 DI 账号/,
    );
  } finally {
    await server.stop();
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LocalControlServer honors --no-session ephemeral mode and strict --model checks against PiService", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-ipc-pi-"));
  const service = new PiService({ dataDir });
  const server = new LocalControlServer({ dataDir, service, isolationMode: "none" });
  try {
    await service.admin.setCustomProvider({
      id: "gw",
      baseUrl: "https://gw.example.com/v1",
      protocol: "openai-completions",
      models: [{ id: "gpt-6-luna" }, { id: "gpt-5-mini" }],
    });
    await service.admin.setApiKey("gw", "sk-test");
    await service.admin.setDefaultModel("gw/gpt-6-luna");
    await server.start();

    const ephemeralRes = await tryAskViaLocalControl({
      dataDir,
      text: "/session",
      model: "gw/gpt-5-mini",
      ephemeral: true,
    });
    assert.equal(ephemeralRes.handled, true);
    assert.match(ephemeralRes.message.status?.detail ?? "", /内存会话/);
    assert.match(ephemeralRes.message.text, /gw\/gpt-5-mini/);
    assert.deepEqual(await findJsonl(dataDir), []);

    await assert.rejects(
      () => tryAskViaLocalControl({ dataDir, text: "/session", model: "gpt", ephemeral: true }),
      /匹配到多个模型/,
    );
  } finally {
    await server.stop();
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LocalControlServer never mints tokens for managed di_* accounts, blocks /admin from non-owners, and terminates runtimes on external disable", async () => {
  if (typeof process.getuid !== "function" || process.getuid() === 0) return;
  const myUid = process.getuid();
  const myGid = typeof process.getgid === "function" ? process.getgid() : myUid;
  const dataDir = await mkdtemp(join(tmpdir(), "di-ipc-sec-"));
  const userSpace = new UserSpace(dataDir);
  const identity = new IdentityService(join(dataDir, "users.json"));
  const backend = new EchoUserBackend();
  const terminated: string[] = [];
  const service = new CoreService({
    userSpace,
    identity,
    fileDelivery: new FileDeliveryService(userSpace),
    backend,
    provider: noProviders,
    globalModels: { async listGlobalModels() { return []; } },
    runtimeAdministration: {
      async listActiveRuntimes() { return []; },
      async abortUser(userId) {
        terminated.push(`abort:${userId}`);
        return { userId, aborted: true, clearedQueuedRequests: false };
      },
      async invalidateUser(userId) {
        terminated.push(`invalidate:${userId}`);
        return true;
      },
    },
  });
  const server = new LocalControlServer({
    dataDir,
    service,
    isolationMode: "os-user",
    ownerUid: myUid + 10_000,
    ownerGid: myGid,
  });
  try {
    // 1. Managed di_* account (even if admin) MUST NOT receive a local control token
    const managedUser = (await identity.initializeAccount("feishu", "abc", "ou_managed", "managed-admin")).user;
    await identity.setAdmin(managedUser.userId, true);
    await identity.setOsUser(managedUser.userId, {
      username: "di_managed",
      uid: myUid,
      gid: myGid,
      homeDir: userSpace.home(managedUser.userId),
      managed: true,
    });
    await server.start();
    await assert.rejects(
      () => tryAskViaLocalControl({ dataDir, text: "/admin user list" }),
      /尚未绑定到 DI 账号/,
    );

    // 2. Non-managed bound admin user gets a token for normal asks, but /admin is strictly blocked over local control
    await identity.setOsUser(managedUser.userId, {
      username: "real_admin_user",
      uid: myUid,
      gid: myGid,
      homeDir: userSpace.home(managedUser.userId),
      managed: false,
    });
    await server.syncTokens();

    const normalRes = await tryAskViaLocalControl({ dataDir, text: "hello-non-admin-ask" });
    assert.equal(normalRes.handled, true);
    assert.equal(normalRes.message.text, `ran-as:${managedUser.userId}:hello-non-admin-ask`);

    const blockedAdmin = await tryAskViaLocalControl({ dataDir, text: "/admin user list" });
    assert.equal(blockedAdmin.handled, true);
    assert.equal(blockedAdmin.message.title, "无权限");
    assert.match(blockedAdmin.message.text, /不允许执行 `\/admin`/);

    // 3. External disable triggers immediate abort + invalidate in daemon
    terminated.length = 0;
    await identity.setStatus(managedUser.userId, "disabled");
    await server.syncTokens();
    assert.deepEqual(terminated, [`abort:${managedUser.userId}`, `invalidate:${managedUser.userId}`]);
  } finally {
    await server.stop();
    await service.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
