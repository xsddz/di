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
