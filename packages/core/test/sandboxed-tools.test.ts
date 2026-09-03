import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceFileBoundary, createSandboxedFileTools } from "../src/infrastructure/pi/agent/pi-sandboxed-tools.js";

test("sandboxed pi file tools retain names and exclude shell tools", () => {
  const names = createSandboxedFileTools("/tmp/workspace").map((tool) => tool.name);
  assert.deepEqual(names, ["read", "edit", "write"]);
  assert.doesNotMatch(names.join(","), /bash|powershell/);
});

test("sandboxed pi definitions enforce the boundary during real tool execution", async () => {
  const home = await mkdtemp(join(tmpdir(), "di-tool-execute-"));
  const workspace = join(home, "workspace");
  const secret = join(home, ".pi", "agent", "auth.json");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "input.txt"), "hello");
  await writeFile(secret, "credential");
  const tools = createSandboxedFileTools(workspace);
  const read = tools.find((tool) => tool.name === "read")!;
  const write = tools.find((tool) => tool.name === "write")!;
  try {
    const result = await read.execute("read-1", { path: "input.txt" }, undefined, undefined, undefined);
    assert.match(JSON.stringify(result), /hello/);
    await write.execute("write-1", { path: "created.txt", content: "created" }, undefined, undefined, undefined);
    await assert.rejects(read.execute("read-2", { path: secret }, undefined, undefined, undefined), /超出当前用户工作区/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("workspace boundary blocks parent, config and symlink escapes", async () => {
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
  const boundary = new WorkspaceFileBoundary(workspace);
  try {
    assert.equal(await boundary.existing(join(workspace, "ok.txt")), join(workspace, "ok.txt"));
    assert.equal(await boundary.writable(join(workspace, "new", "file.txt")), join(workspace, "new", "file.txt"));
    await assert.rejects(boundary.existing(join(agentDir, "auth.json")), /超出当前用户工作区/);
    await assert.rejects(boundary.existing(join(workspace, "..", ".pi", "agent", "auth.json")), /超出当前用户工作区/);
    await assert.rejects(boundary.existing(join(workspace, "escape", "outside.txt")), /符号链接/);
    await assert.rejects(boundary.writable(join(workspace, "escape", "new.txt")), /符号链接/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
