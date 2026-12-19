import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GlobalProviderProxy,
  PiConfigService,
  PiService,
  UserSpace,
  createSubprocessWorkerSpawnResolver,
} from "../src/index.js";

const repoRoot = new URL("../../..", import.meta.url).pathname;
const ADMIN_SECRET_KEY = "sk-admin-top-secret-never-expose-to-worker";

function startMockUpstreamLlm(): Promise<{
  baseUrl: string;
  observedAuthHeaders: string[];
  close(): Promise<void>;
}> {
  const observedAuthHeaders: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const auth = String(req.headers.authorization ?? "");
    observedAuthHeaders.push(auth);
    if (auth !== `Bearer ${ADMIN_SECRET_KEY}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid upstream API key" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
        messages?: Array<{ role: string; content: unknown }>;
      };
      const lastUser = [...(payload.messages ?? [])].reverse().find((m) => m.role === "user");
      const promptText = typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((p: { text?: string }) => p.text ?? "").join("")
          : "";
      const reply = `proxy-verified:${promptText.slice(0, 40)}`;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const id = "chatcmpl-iso-test";
      const created = Math.floor(Date.now() / 1000);
      const model = payload.model ?? "iso-model";
      res.write(`data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        observedAuthHeaders,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test("multi-process Worker + GlobalProviderProxy streams LLM responses without leaking admin API keys", async () => {
  const upstream = await startMockUpstreamLlm();
  const dataDir = await mkdtemp(join(tmpdir(), "di-worker-ipc-e2e-"));
  const prevFeishuSecret = process.env.FEISHU_DEFAULT_APP_SECRET;
  process.env.FEISHU_DEFAULT_APP_SECRET = "sec-daemon-must-never-leak";

  const userSpaceHint = new UserSpace(dataDir);
  const service = new PiService({
    dataDir,
    osUserIsolation: {
      settings: { userPrefix: "di_", homeBaseDir: "/home", group: "di-users", shell: "/bin/bash" },
      execArgs: [process.execPath, join(repoRoot, "apps/di/dist/main.js")],
      customSpawnResolver: createSubprocessWorkerSpawnResolver({
        userSpace: userSpaceHint,
        execArgs: [process.execPath, join(repoRoot, "apps/di/dist/main.js")],
      }),
    },
  });

  try {
    // 1. Admin configures global custom provider + secret key in Control Plane
    await service.admin.setCustomProvider({
      id: "corp",
      baseUrl: upstream.baseUrl,
      protocol: "openai-completions",
      models: [{ id: "iso-model", name: "Isolated Model" }],
    });
    await service.admin.setApiKey("corp", ADMIN_SECRET_KEY);
    await service.admin.setDefaultModel("corp/iso-model");

    // 2. User A chats through isolated Worker subprocess -> GlobalProviderProxy -> upstream mock LLM
    const userA = (await service.identity.resolveIdentityOrCreate("feishu", "default", "ou_a", "Alice")).user;
    await service.identity.initializeAccount("feishu", "default", "ou_a", "alice");
    const streamedSnapshots: string[] = [];
    const replyA = await service.handleChannelMessage(
      {
        type: "text",
        platform: "feishu",
        channelInstanceId: "default",
        platformUserId: "ou_a",
        text: "hello-isolated-world",
      },
      {
        onProgress: async (progress) => { streamedSnapshots.push(progress.text); },
      },
    );

    assert.equal(replyA.status?.state, "success", replyA.text);
    assert.match(replyA.text, /proxy-verified:hello-isolated-world/);
    assert.ok(streamedSnapshots.some((text) => text.includes("proxy-verified:")));
    assert.ok(upstream.observedAuthHeaders.includes(`Bearer ${ADMIN_SECRET_KEY}`));

    // 3. Verify Worker process env and disk files contain ZERO admin API keys or Feishu secrets
    const shellCheck = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "default",
      platformUserId: "ou_a",
      text: "!env",
    });
    assert.doesNotMatch(shellCheck.text, new RegExp(ADMIN_SECRET_KEY));
    assert.doesNotMatch(shellCheck.text, /sec-daemon-must-never-leak/);
    assert.doesNotMatch(shellCheck.text, /FEISHU_DEFAULT_APP_SECRET/);

    const mergedModelsRaw = await readFile(join(userSpaceHint.agentDir(userA.userId), "models.merged.json"), "utf8");
    assert.doesNotMatch(mergedModelsRaw, new RegExp(ADMIN_SECRET_KEY));
    assert.match(mergedModelsRaw, /http:\/\/127\.0\.0\.1:\d+\/p\/corp/);

    // 4. Verify invalid proxy token is rejected with 401
    const proxyBaseMatch = mergedModelsRaw.match(/(http:\/\/127\.0\.0\.1:\d+)/);
    assert.ok(proxyBaseMatch?.[1]);
    const unauthRes = await fetch(`${proxyBaseMatch[1]}/p/corp/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer di_px_forged_token", "content-type": "application/json" },
      body: JSON.stringify({ model: "iso-model", messages: [] }),
    });
    assert.equal(unauthRes.status, 401);

    // 5. Verify Worker-delegated inbox write + FileDeliveryService propose & confirm work end-to-end
    const savedPath = await service.userSpace.writeInboxFile(userA.userId, "note.txt", Buffer.from("hello-delivery", "utf8"));
    assert.ok(savedPath.includes("inbox"));
    await writeFile(join(userSpaceHint.workspace(userA.userId), "report.txt"), "quarterly-report", "utf8");
    const files = await service.userSpace.listWorkspaceFiles(userA.userId);
    assert.ok(files.some((f) => f.relativePath === "report.txt"));
    const proposal = await service.fileDelivery.propose(userA.userId, "report.txt");
    const attachment = await service.fileDelivery.confirm(userA.userId, proposal.token);
    assert.equal(Buffer.from(attachment.data, "base64").toString("utf8"), "quarterly-report");

    // 6. Verify second user runs in a distinct Worker process (separate PID)
    await service.identity.initializeAccount("feishu", "default", "ou_b", "bob");
    const pidA = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "default",
      platformUserId: "ou_a",
      text: "!node -e \"console.log(process.ppid)\"",
    });
    const pidB = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "default",
      platformUserId: "ou_b",
      text: "!node -e \"console.log(process.ppid)\"",
    });
    assert.notEqual(pidA.text.trim(), pidB.text.trim());

    // 7. Disabling user terminates Worker and revokes proxy token
    await service.admin.execute(`user disable ${userA.userId}`);
    const disabledReply = await service.handleChannelMessage({
      type: "text",
      platform: "feishu",
      channelInstanceId: "default",
      platformUserId: "ou_a",
      text: "should-be-blocked",
    });
    assert.match(disabledReply.title ?? "", /已禁用/);
  } finally {
    if (prevFeishuSecret === undefined) delete process.env.FEISHU_DEFAULT_APP_SECRET;
    else process.env.FEISHU_DEFAULT_APP_SECRET = prevFeishuSecret;
    await service.shutdown();
    await upstream.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("GlobalProviderProxy rejects oversized request bodies with HTTP 413", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-proxy-limit-"));
  const userSpace = new UserSpace(dataDir);
  const configService = new PiConfigService(userSpace);
  const proxy = new GlobalProviderProxy(configService, { maxRequestBodyBytes: 64 });
  try {
    await configService.setGlobalCustomProvider({
      id: "corp",
      baseUrl: "http://127.0.0.1:9/v1",
      protocol: "openai-completions",
      models: [{ id: "m1" }],
    });
    await configService.setGlobalApiKey("corp", "sk-test-key");
    await proxy.start();
    const token = proxy.issueToken("u_limit");

    const res = await fetch(`${proxy.baseUrl}/p/corp/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ data: "x".repeat(256) }),
    });
    assert.equal(res.status, 413);
    const body = await res.json() as { error?: { message?: string } };
    assert.match(body.error?.message ?? "", /exceeds limit/i);
  } finally {
    await proxy.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
