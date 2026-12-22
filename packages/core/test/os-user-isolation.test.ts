import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  IdentityService,
  LinuxUserProvisioner,
  deriveLinuxUsername,
  parsePasswdLine,
} from "../src/index.js";
import { createNdjsonParser } from "../src/infrastructure/pi/worker/worker-protocol.js";

const repoRoot = new URL("../../..", import.meta.url).pathname;

test("deriveLinuxUsername and parsePasswdLine enforce POSIX safety", () => {
  assert.equal(deriveLinuxUsername("u_a1b2c3", "di_"), "di_a1b2c3");
  assert.match(deriveLinuxUsername("user with 中文 & symbols!", "di_"), /^di_[a-f0-9]{12}$/);
  assert.ok(deriveLinuxUsername("u_very_long_identifier_exceeding_limit_123456", "di_").length <= 24);
  assert.throws(() => deriveLinuxUsername("u_123", "BAD!"), /前缀无效/);

  const parsed = parsePasswdLine("di_a1b2c3:x:1005:998:DI User u_a1b2c3:/home/di_a1b2c3:/bin/bash");
  assert.deepEqual(parsed, {
    username: "di_a1b2c3",
    uid: 1005,
    gid: 998,
    homeDir: "/home/di_a1b2c3",
  });
  assert.equal(parsePasswdLine(""), undefined);
  assert.equal(parsePasswdLine("malformed"), undefined);
});

test("LinuxUserProvisioner provisions idempotently, locks password, enforces 0700 and validates bind-os", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-os-provisioner-"));
  const identity = new IdentityService(join(dataDir, "users.json"));
  const passwdDb = new Map<string, string>([
    ["root", "root:x:0:0:root:/root:/bin/bash"],
    ["daemon", "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin"],
    ["alice", "alice:x:1001:1001:Alice:/home/alice:/bin/bash"],
  ]);
  const groups = new Set<string>();
  const calls: string[] = [];

  const provisioner = new LinuxUserProvisioner({
    settings: {
      userPrefix: "di_",
      homeBaseDir: "/home",
      group: "di-users",
      shell: "/bin/bash",
    },
    platform: "linux",
    getuid: () => 0,
    fileExists: (p) => p === "/bin/bash",
    runCommand: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "which") return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (cmd === "getent" && args[0] === "passwd") {
        const line = passwdDb.get(args[1]!);
        return line ? { status: 0, stdout: `${line}\n`, stderr: "" } : { status: 2, stdout: "", stderr: "" };
      }
      if (cmd === "getent" && args[0] === "group") {
        return groups.has(args[1]!) ? { status: 0, stdout: `${args[1]}:x:998:\n`, stderr: "" } : { status: 2, stdout: "", stderr: "" };
      }
      if (cmd === "groupadd") {
        groups.add(args[args.length - 1]!);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "useradd") {
        const username = args[args.length - 1]!;
        passwdDb.set(username, `${username}:x:1010:998:DI User:/home/${username}:/bin/bash`);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "passwd" || cmd === "chown" || cmd === "chmod") {
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected command ${cmd}` };
    },
  });

  try {
    const prereq = provisioner.checkPrerequisites();
    assert.equal(prereq.ok, true);

    const user1 = (await identity.resolveIdentityOrCreate("feishu", "default", "ou_1", "User One")).user;
    const bound1 = await provisioner.ensureProvisioned(user1.userId, identity);
    assert.equal(bound1.uid, 1010);
    assert.equal(bound1.gid, 998);
    assert.equal(bound1.managed, true);
    assert.match(bound1.homeDir, /^\/home\/di_/);
    assert.ok(calls.some((c) => c.startsWith("groupadd --system di-users")));
    assert.ok(calls.some((c) => c.startsWith("useradd --create-home")));
    assert.ok(calls.some((c) => c.startsWith(`passwd -l ${bound1.username}`)));
    assert.ok(calls.some((c) => c === `chmod 0700 ${bound1.homeDir}`));

    // Second call is idempotent and does not invoke useradd again
    const useraddCountBefore = calls.filter((c) => c.startsWith("useradd ")).length;
    const boundAgain = await provisioner.ensureProvisioned(user1.userId, identity);
    assert.deepEqual(boundAgain, bound1);
    assert.equal(calls.filter((c) => c.startsWith("useradd ")).length, useraddCountBefore);

    // bindExistingUser rejects root and system UIDs (< 1000), accepts ordinary user, and prevents duplicate binding
    const user2 = (await identity.resolveIdentityOrCreate("feishu", "default", "ou_2", "User Two")).user;
    await assert.rejects(() => provisioner.bindExistingUser(user2.userId, "root", identity), /root/);
    await assert.rejects(() => provisioner.bindExistingUser(user2.userId, "daemon", identity), /< 1000/);

    const aliceBound = await provisioner.bindExistingUser(user2.userId, "alice", identity);
    assert.equal(aliceBound.username, "alice");
    assert.equal(aliceBound.uid, 1001);
    assert.equal(aliceBound.homeDir, "/home/alice");
    assert.equal(aliceBound.managed, false);

    const user3 = (await identity.resolveIdentityOrCreate("feishu", "default", "ou_3", "User Three")).user;
    await assert.rejects(() => provisioner.bindExistingUser(user3.userId, "alice", identity), /已绑定到其他 DI 用户/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LinuxUserProvisioner.checkPrerequisites fails closed on non-Linux or non-root", () => {
  const macProv = new LinuxUserProvisioner({
    settings: { userPrefix: "di_", homeBaseDir: "/home", group: "di-users", shell: "/bin/bash" },
    platform: "darwin",
    getuid: () => 501,
  });
  assert.equal(macProv.checkPrerequisites().ok, false);

  const nonRootLinux = new LinuxUserProvisioner({
    settings: { userPrefix: "di_", homeBaseDir: "/home", group: "di-users", shell: "/bin/bash" },
    platform: "linux",
    getuid: () => 1000,
    fileExists: () => true,
    runCommand: () => ({ status: 0, stdout: "/usr/bin/ok\n", stderr: "" }),
  });
  const res = nonRootLinux.checkPrerequisites();
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("root")));
});

test("di _worker fails closed with exit code 77 when expected UID is 0 or mismatched", () => {
  const resRoot = spawnSync(
    process.execPath,
    ["apps/di/dist/main.js", "_worker", "--expect-uid", "0", "--expect-gid", "0"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(resRoot.status, 77);
  assert.match(resRoot.stderr, /worker-security/);

  const resMismatch = spawnSync(
    process.execPath,
    ["apps/di/dist/main.js", "_worker", "--expect-uid", "999999", "--expect-gid", "999999"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(resMismatch.status, 77);
  assert.match(resMismatch.stderr, /worker-security/);
});

test("createNdjsonParser decodes split multi-byte UTF-8 cleanly and recovers after oversized frames", () => {
  const received: unknown[] = [];
  const errors: string[] = [];
  const parser = createNdjsonParser(
    (msg) => received.push(msg),
    (err) => errors.push(err.message),
    64,
  );

  // Split a multi-byte Chinese/emoji UTF-8 payload across two chunks mid-character
  const payload = Buffer.from(`${JSON.stringify({ msg: "你好世界🚀" })}\n`, "utf8");
  const splitAt = payload.indexOf(0xe4) + 1; // right inside first byte of '你'
  parser(payload.subarray(0, splitAt));
  parser(payload.subarray(splitAt));
  assert.deepEqual(received, [{ msg: "你好世界🚀" }]);
  assert.equal(errors.length, 0);

  // Push an oversized frame (> 64 bytes) followed by a valid frame; parser must report error & recover cleanly
  parser(Buffer.from(`{"oversize":"${"x".repeat(120)}"}\n{"ok":true}\n`, "utf8"));
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /限制/);
  assert.deepEqual(received, [{ msg: "你好世界🚀" }, { ok: true }]);
});

test("LinuxUserProvisioner rejects gid=0, nobody(65534), and symlink homeDir before privileged chown/chmod", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-os-sec-"));
  const identity = new IdentityService(join(dataDir, "users.json"));
  const passwdDb = new Map<string, string>([
    ["rootgrp", "rootgrp:x:1005:0:Bad Gid:/home/rootgrp:/bin/bash"],
    ["nobody", "nobody:x:65534:65534:Nobody:/nonexistent:/usr/sbin/nologin"],
    ["symuser", "symuser:x:1006:1006:Symlink User:/home/symuser:/bin/bash"],
  ]);
  const calls: string[] = [];
  const provisioner = new LinuxUserProvisioner({
    settings: { userPrefix: "di_", homeBaseDir: "/home", group: "di-users", shell: "/bin/bash" },
    platform: "linux",
    getuid: () => 0,
    fileExists: () => true,
    lstat: (p) => ({
      isSymbolicLink: () => p === "/home/symuser",
      isDirectory: () => p !== "/home/symuser",
    }),
    runCommand: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "which") return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (cmd === "getent" && args[0] === "passwd") {
        const line = passwdDb.get(args[1]!);
        return line ? { status: 0, stdout: `${line}\n`, stderr: "" } : { status: 2, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  try {
    const u1 = (await identity.resolveIdentityOrCreate("feishu", "default", "ou_s1", "S1")).user;
    await assert.rejects(() => provisioner.bindExistingUser(u1.userId, "rootgrp", identity), /root/);
    await assert.rejects(() => provisioner.bindExistingUser(u1.userId, "nobody", identity), /65534/);
    await assert.rejects(() => provisioner.bindExistingUser(u1.userId, "symuser", identity), /不是有效目录/);
    assert.equal(calls.some((c) => c.startsWith("chown ") || c.startsWith("chmod ")), false);

    // IdentityService rejects non-absolute homeDir and catches trailing-slash homeDir collisions
    await assert.rejects(
      () => identity.setOsUser(u1.userId, { username: "rel", uid: 1020, gid: 1020, homeDir: "relative/home", managed: false }),
      /绝对路径/,
    );
    await identity.setOsUser(u1.userId, { username: "norm1", uid: 1021, gid: 1021, homeDir: "/home/norm/", managed: false });
    const u2 = (await identity.resolveIdentityOrCreate("feishu", "default", "ou_s2", "S2")).user;
    await assert.rejects(
      () => identity.setOsUser(u2.userId, { username: "norm2", uid: 1022, gid: 1022, homeDir: "/home/norm", managed: false }),
      /已绑定/,
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
