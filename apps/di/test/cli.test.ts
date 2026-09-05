import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CliAdapter } from "../src/channels/cli/cli-adapter.js";

const cwd = new URL("../../..", import.meta.url).pathname;

async function run(args: string[], dataDir: string, input?: string): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["apps/di/dist/main.js", ...args], {
      cwd,
      env: { ...process.env, PI_SERVICE_DATA_DIR: dataDir },
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ exitCode, stdout: stdout.trim(), stderr: stderr.trim() }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function findJsonl(directory: string): Promise<string[]> {
  const found: string[] = [];
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.name.endsWith(".jsonl")) found.push(child);
    }
  }
  await visit(directory);
  return found;
}

test("CLI accepts argument, stdin and JSON output", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-cli-test-"));
  try {
    const argument = await run(["ask", "/help"], dataDir);
    assert.equal(argument.exitCode, 0, argument.stderr);
    assert.match(argument.stdout, /\/help/);

    const piped = await run(["ask"], dataDir, "/help");
    assert.equal(piped.exitCode, 0, piped.stderr);
    assert.match(piped.stdout, /\/help/);

    const json = await run(["ask", "--json", "/help"], dataDir);
    assert.equal(json.exitCode, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as { text?: string };
    assert.match(parsed.text ?? "", /\/help/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("CliAdapter forwards explicit files as standard attachments", async () => {
  const cli = new CliAdapter({
    message: "inspect",
    attachments: [{ type: "file", name: "a.txt", mimeType: "text/plain", size: 1, data: "YQ==" }],
  });
  const result = await cli.run(async (incoming) => {
    assert.equal(incoming.type, "attachment");
    if (incoming.type === "attachment") {
      assert.equal(incoming.text, "inspect");
      assert.equal(incoming.attachments[0]?.name, "a.txt");
    }
    return { text: "ok" };
  });
  assert.equal(result.text, "ok");
});

test("CliAdapter exposes auth continuations but rejects them without a TTY", async () => {
  const cli = new CliAdapter({ message: "/provider auth test" });
  await assert.rejects(cli.run(async (_incoming, context) => {
    assert.ok(context?.onProgress);
    assert.ok(context?.requestInput);
    return { text: await context.requestInput({
      type: "text",
      purpose: "authentication",
      providerId: "test",
      title: "Auth",
      message: "Domain",
    }) };
  }), /不是交互终端/);
});

test("CLI no-session mode does not create session JSONL", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-cli-memory-test-"));
  try {
    const result = await run(["ask", "--no-session", "/help"], dataDir);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(await findJsonl(dataDir), []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
