import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService, IdentityService } from "../src/index.js";
import type { RuntimeAdministration } from "../src/index.js";

const models = { async listGlobalModels() { return []; } };

test("AdminService manages admin role, user status and runtime operations", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-admin-test-"));
  const identity = new IdentityService(join(dataDir, "users.json"));
  const user = (await identity.resolveIdentityOrCreate("local", "test", "admin-target", "Target")).user;
  const calls: string[] = [];
  const runtimes: RuntimeAdministration = {
    async listActiveRuntimes() { return [{ userId: user.userId, activeOperation: "chat", queued: true, queuedRequests: 2, cached: true }]; },
    async abortUser(userId) { calls.push(`abort:${userId}`); return { userId, aborted: true, clearedQueuedRequests: true }; },
    async invalidateUser(userId) { calls.push(`invalidate:${userId}`); return true; },
  };
  const admin = new AdminService(identity, models, runtimes);
  try {
    assert.match(await admin.execute(`grant ${user.userId}`), /已授予/);
    assert.equal((await identity.findUser(user.userId))?.isAdmin, true);
    assert.match(await admin.execute(`revoke ${user.userId}`), /已撤销/);
    assert.equal((await identity.findUser(user.userId))?.isAdmin, false);
    // Legacy `admin grant|revoke` remains supported
    assert.match(await admin.execute(`admin grant ${user.userId}`), /已授予/);
    assert.equal((await identity.findUser(user.userId))?.isAdmin, true);
    assert.match(await admin.execute("runtime list"), /chat \[queued:2\] \[cached\]/);
    assert.match(await admin.execute(`runtime abort ${user.userId}`), /已中止活动操作/);
    assert.match(await admin.execute(`user disable ${user.userId}`), /已禁用/);
    assert.equal((await identity.findUser(user.userId))?.status, "disabled");
    assert.deepEqual(calls, [`abort:${user.userId}`, `abort:${user.userId}`, `invalidate:${user.userId}`]);
    assert.match(await admin.execute(`user enable ${user.userId}`), /已启用/);
    assert.match(await admin.execute(`admin revoke ${user.userId}`), /已撤销/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("IdentityService reloads external users.json updates and does not clobber them", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-identity-sync-"));
  const storePath = join(dataDir, "users.json");
  const daemonIdentity = new IdentityService(storePath);
  const cliIdentity = new IdentityService(storePath);
  try {
    const first = (await daemonIdentity.resolveIdentityOrCreate("feishu", "default", "ou_1", "Alice")).user;
    assert.equal(first.isAdmin, false);

    // External CLI process grants admin and disables user while daemon holds cached store
    await cliIdentity.setAdmin(first.userId, true);
    await cliIdentity.setStatus(first.userId, "disabled");

    // Daemon must immediately see external updates without restarting
    const refreshed = await daemonIdentity.findUser(first.userId);
    assert.equal(refreshed?.isAdmin, true);
    assert.equal(refreshed?.status, "disabled");

    // Subsequent write in daemon must preserve CLI's updates (no silent clobber)
    const second = (await daemonIdentity.resolveIdentityOrCreate("feishu", "reviewer", "ou_2", "Bob")).user;
    const afterWrite = await cliIdentity.findUser(first.userId);
    assert.equal(afterWrite?.isAdmin, true);
    assert.equal(afterWrite?.status, "disabled");
    assert.ok(await cliIdentity.findUser(second.userId));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("AdminService userList displays multi-bot identity bindings", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-admin-bindings-"));
  const identity = new IdentityService(join(dataDir, "users.json"));
  const runtimes: RuntimeAdministration = {
    async listActiveRuntimes() { return []; },
    async abortUser(userId) { return { userId, aborted: false, clearedQueuedRequests: false }; },
    async invalidateUser() { return false; },
  };
  const admin = new AdminService(identity, models, runtimes);
  try {
    await identity.initializeAccount("feishu", "default", "ou_alice", "alice");
    await identity.initializeAccount("feishu", "reviewer", "ou_bob", "bob");
    const output = await admin.execute("user list");
    assert.match(output, /feishu:default\(alice\)/);
    assert.match(output, /feishu:reviewer\(bob\)/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("AdminService user rename and user unbind allow renaming or clean re-initialization", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-admin-rename-unbind-"));
  const identity = new IdentityService(join(dataDir, "users.json"));
  const runtimeCalls: string[] = [];
  const runtimes: RuntimeAdministration = {
    async listActiveRuntimes() { return []; },
    async abortUser(userId) { runtimeCalls.push(`abort:${userId}`); return { userId, aborted: false, clearedQueuedRequests: false }; },
    async invalidateUser(userId) { runtimeCalls.push(`invalidate:${userId}`); return true; },
  };
  const admin = new AdminService(identity, models, runtimes);
  try {
    const first = await identity.initializeAccount("feishu", "abc", "ou_user1", "旧名字");
    await identity.initializeAccount("feishu", "abc", "ou_user2", "bob");

    // Duplicate name inside same instance must be rejected
    await assert.rejects(() => admin.execute(`user rename ${first.user.userId} bob`), /已被.*使用/);

    // Rename succeeds and preserves userId
    const renamedOut = await admin.execute(`user rename ${first.user.userId} alice`);
    assert.match(renamedOut, /alice/);
    const afterRename = await identity.resolveIdentityOrCreate("feishu", "abc", "ou_user1");
    assert.equal(afterRename.user.userId, first.user.userId);
    assert.equal(afterRename.identity.accountName, "alice");

    // Unbind removes channel identity, aborts/invalidates runtime, and lets same Feishu user re-init cleanly
    const unbindOut = await admin.execute(`user unbind ${first.user.userId} feishu:abc`);
    assert.match(unbindOut, /已解绑.*feishu:abc/);
    assert.deepEqual(runtimeCalls, [`abort:${first.user.userId}`, `invalidate:${first.user.userId}`]);

    const reResolved = await identity.resolveIdentityOrCreate("feishu", "abc", "ou_user1");
    assert.notEqual(reResolved.user.userId, first.user.userId);
    assert.equal(reResolved.identity.accountName, undefined);

    const reInitialized = await identity.initializeAccount("feishu", "abc", "ou_user1", "abcde");
    assert.equal(reInitialized.identity.accountName, "abcde");
    assert.equal(reInitialized.user.userId, reResolved.user.userId);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
