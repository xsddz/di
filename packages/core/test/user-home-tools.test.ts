import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserHomeFileBoundary, createUserHomeFileTools } from "../src/infrastructure/pi/agent/pi-user-home-tools.js";
import { UserSpace } from "../src/index.js";

test("user-home-scoped pi file tools retain the read/edit/write definitions", () => {
  const names = createUserHomeFileTools("/tmp/user-home", "/tmp/user-home/workspace").map((tool) => tool.name);
  assert.deepEqual(names, ["read", "edit", "write"]);
});

test("user-home-scoped pi definitions access workspace and agent state", async () => {
  const home = await mkdtemp(join(tmpdir(), "di-tool-execute-"));
  const workspace = join(home, "workspace");
  const secret = join(home, ".pi", "agent", "auth.json");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "input.txt"), "hello");
  await writeFile(secret, "credential");
  const tools = createUserHomeFileTools(home, workspace);
  const read = tools.find((tool) => tool.name === "read")!;
  const write = tools.find((tool) => tool.name === "write")!;
  try {
    const result = await read.execute("read-1", { path: "input.txt" }, undefined, undefined, undefined);
    assert.match(JSON.stringify(result), /hello/);
    const secretResult = await read.execute("read-2", { path: "..\/.pi/agent/auth.json" }, undefined, undefined, undefined);
    assert.match(JSON.stringify(secretResult), /credential/);
    await write.execute("write-1", { path: "../notes/created.txt", content: "created" }, undefined, undefined, undefined);
    // Tilde paths (~/) expand to per-user homeDir rather than host os.homedir() (critical in none isolation mode)
    await write.execute("write-2", { path: "~/.pi/agent/SOUL.md", content: "I am XiaoDi" }, undefined, undefined, undefined);
    const tildeRead = await read.execute("read-3", { path: "~/.pi/agent/SOUL.md" }, undefined, undefined, undefined);
    assert.match(JSON.stringify(tildeRead), /I am XiaoDi/);
    // Files starting with ASCII "BM" (e.g. BM25) must NOT be misclassified as BMP images
    await writeFile(join(workspace, "bm25.md"), "BM25 ranking algorithm\nscore = idf * tf\n", "utf8");
    const bmResult = await read.execute("read-3", { path: "bm25.md" }, undefined, undefined, undefined);
    assert.match(JSON.stringify(bmResult), /BM25 ranking algorithm/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("user home boundary blocks parent and symlink escapes", async () => {
  const home = await mkdtemp(join(tmpdir(), "di-tool-boundary-"));
  const workspace = join(home, "workspace");
  const agentDir = join(home, ".pi", "agent");
  const outside = await mkdtemp(join(tmpdir(), "di-tool-outside-"));
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(workspace, "ok.txt"), "ok");
  await writeFile(join(agentDir, "auth.json"), "secret");
  await writeFile(join(outside, "outside.txt"), "outside");
  await symlink(outside, join(workspace, "escape"));
  const boundary = new UserHomeFileBoundary(home, workspace);
  try {
    assert.equal(await boundary.existing("ok.txt"), join(workspace, "ok.txt"));
    assert.equal(await boundary.existing("../.pi/agent/auth.json"), join(agentDir, "auth.json"));
    assert.equal(await boundary.existing(join(agentDir, "auth.json")), join(agentDir, "auth.json"));
    assert.equal(await boundary.writable("../notes/new.txt"), join(home, "notes", "new.txt"));
    await assert.rejects(boundary.existing("../../outside.txt"), /超出当前用户家目录/);
    await assert.rejects(boundary.existing(join(outside, "outside.txt")), /超出当前用户家目录/);
    await assert.rejects(boundary.existing("escape/outside.txt"), /符号链接/);
    await assert.rejects(boundary.writable("escape/new.txt"), /符号链接/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("UserSpace blocks symlinked workspace root across read, output, list, and ensureHome", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-us-sym-"));
  const outside = await mkdtemp(join(tmpdir(), "di-us-outside-"));
  const userSpace = new UserSpace(dataDir);
  try {
    const userId = "u_sym";
    await mkdir(userSpace.home(userId), { recursive: true });
    await writeFile(join(outside, "secret.txt"), "top-secret", "utf8");
    await symlink(outside, userSpace.workspace(userId));

    await assert.rejects(() => userSpace.readWorkspaceFile(userId, "secret.txt"), /符号链接/);
    await assert.rejects(() => userSpace.resolveWorkspaceOutputPath(userId, "out.html"), /符号链接/);
    await assert.rejects(() => userSpace.ensureHome(userId), /符号链接/);
    assert.deepEqual(await userSpace.listWorkspaceFiles(userId), []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
