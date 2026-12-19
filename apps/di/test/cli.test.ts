import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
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

test("CLI help uses standard command, argument and option hierarchy", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-cli-help-test-"));
  try {
    const root = await run(["--help"], dataDir);
    assert.equal(root.exitCode, 0, root.stderr);
    assert.match(root.stdout, /Usage: di \[options\] \[command\]/);
    assert.match(root.stdout, /Commands:/);
    assert.doesNotMatch(root.stdout, /参数约定|示例：|admin <args\.\.\.>/);
    assert.doesNotMatch(root.stdout, /^\s+user\s/m);

    const ask = await run(["ask", "--help"], dataDir);
    assert.equal(ask.exitCode, 0, ask.stderr);
    assert.match(ask.stdout, /Usage: di ask \[options\] \[message\.\.\.\]/);
    assert.match(ask.stdout, /Arguments:/);
    assert.match(ask.stdout, /message.*省略时从 stdin 读取/);
    assert.doesNotMatch(ask.stdout, /输入说明|示例：/);

    const admin = await run(["admin", "--help"], dataDir);
    assert.equal(admin.exitCode, 0, admin.stderr);
    assert.match(admin.stdout, /model.*管理全局模型目录/);
    assert.match(admin.stdout, /user.*管理内部用户/);
    assert.match(admin.stdout, /grant <userId>.*授予用户管理员权限/);
    assert.doesNotMatch(admin.stdout, /^\s+runtime\b/m);
    assert.doesNotMatch(admin.stdout, /role\|admin/);

    const merge = await run(["admin", "user", "merge", "--help"], dataDir);
    assert.equal(merge.exitCode, 0, merge.stderr);
    assert.match(merge.stdout, /Usage: di admin user merge \[options\] <from> <to>/);
    assert.match(merge.stdout, /from.*来源用户 ID/);
    assert.match(merge.stdout, /to.*目标用户 ID/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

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

test("CLI creates a new persistent Session for each independent ask", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-cli-independent-test-"));
  let requests = 0;
  const server = createServer(async (request, response) => {
    for await (const _ of request) { /* consume */ }
    requests += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "test-model",
      choices: [{ index: 0, delta: { role: "assistant", content: `reply-${requests}` }, finish_reason: null }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "test-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server did not bind");
  try {
    const configDir = join(dataDir, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "models.json"), JSON.stringify({
      defaultModel: "test/test-model",
      providers: {
        test: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-completions",
          models: [{ id: "test-model", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024 }],
        },
      },
    }));
    await writeFile(join(configDir, "auth.json"), JSON.stringify({
      test: { type: "api_key", key: "test-only" },
    }));
    const first = await run(["ask", "first"], dataDir);
    assert.equal(first.exitCode, 0, first.stderr);
    assert.equal(first.stdout, "reply-1");
    const second = await run(["ask", "second"], dataDir);
    assert.equal(second.exitCode, 0, second.stderr);
    assert.equal(second.stdout, "reply-2");
    assert.equal((await findJsonl(dataDir)).length, 2);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
    await rm(dataDir, { recursive: true, force: true });
  }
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
