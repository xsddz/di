import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertBrowserUrlAllowed,
  CdpBrowserManager,
  createSubprocessWorkerSpawnResolver,
  detectBrowserExecutable,
  isPrivateIpAddress,
  PiService,
  UserSpace,
  WorkspacePreviewServer,
  type BrowserPort,
} from "../src/index.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WORKER_CLI = resolve(REPO_ROOT, "apps/di/dist/main.js");

function buildServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = len;
  } else if (len < 65536) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  payload.copy(frame, offset);
  return frame;
}

/** 轻量本地 Mock CDP 服务端：验证 RFC 6455 客户端握手、Authorization 头、大帧截图与多用户 BrowserContext 隔离。 */
async function startMockCdpServer(expectedToken: string) {
  let ctxSeq = 0;
  let targetSeq = 0;
  let sessionSeq = 0;
  const createdContexts: string[] = [];
  const seenAuthHeaders: string[] = [];
  const largePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(70_000, 0x41), // > 65535 bytes to exercise 64-bit WS frame length decoding
  ]);
  const largePngBase64 = largePng.toString("base64");

  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      seenAuthHeaders.push(String(req.headers.authorization ?? ""));
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401).end("Unauthorized");
        return;
      }
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        Browser: "MockChrome/130.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/mock`,
      }));
      return;
    }
    res.writeHead(404).end();
  });

  const sockets = new Set<Socket>();
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    seenAuthHeaders.push(String(req.headers.authorization ?? ""));
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));

    let rx = Buffer.alloc(0);
    let currentUrl = "about:blank";
    socket.on("data", (chunk: Buffer) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 2) {
        const opcode = rx[0]! & 0x0f;
        const masked = (rx[1]! & 0x80) !== 0;
        let len = rx[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rx.length < offset + 2) return;
          len = rx.readUInt16BE(offset);
          offset += 2;
        } else if (len === 127) {
          if (rx.length < offset + 8) return;
          len = Number(rx.readBigUInt64BE(offset));
          offset += 8;
        }
        const maskLen = masked ? 4 : 0;
        if (rx.length < offset + maskLen + len) return;
        const payload = Buffer.from(rx.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = rx.subarray(offset, offset + 4);
          for (let i = 0; i < len; i += 1) payload[i] = payload[i]! ^ mask[i & 3]!;
        }
        rx = rx.subarray(offset + maskLen + len);
        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (opcode !== 0x01) continue;
        const msg = JSON.parse(payload.toString("utf8")) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        const reply = (result: Record<string, unknown>) => {
          socket.write(buildServerWsFrame(0x01, Buffer.from(JSON.stringify({ id: msg.id, result }), "utf8")));
        };
        const emit = (method: string, params: Record<string, unknown>, sessionId?: string) => {
          socket.write(buildServerWsFrame(0x01, Buffer.from(JSON.stringify({ method, params, sessionId }), "utf8")));
        };

        switch (msg.method) {
          case "Target.createBrowserContext": {
            const id = `ctx_${++ctxSeq}`;
            createdContexts.push(id);
            reply({ browserContextId: id });
            break;
          }
          case "Target.createTarget": {
            reply({ targetId: `target_${++targetSeq}` });
            break;
          }
          case "Target.attachToTarget": {
            reply({ sessionId: `sid_${++sessionSeq}` });
            break;
          }
          case "Page.navigate": {
            currentUrl = String(msg.params?.url ?? "about:blank");
            reply({ frameId: "frame_1" });
            setTimeout(() => emit("Page.loadEventFired", {}, msg.sessionId), 10);
            break;
          }
          case "Runtime.evaluate": {
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("MAX_ELEMENTS")) {
              reply({
                result: {
                  value: {
                    url: currentUrl,
                    title: "Mock Remote Page",
                    scroll: { y: 0, viewportHeight: 800, documentHeight: 1600 },
                    elements: [{ ref: "e1", role: "button", name: "Submit" }],
                    textExcerpt: "Mock Remote Content",
                  },
                },
              });
            } else if (expr.includes("location.href")) {
              reply({ result: { value: { url: currentUrl, title: "Mock Remote Page" } } });
            } else {
              reply({ result: { value: "42" } });
            }
            break;
          }
          case "Page.captureScreenshot": {
            reply({ data: largePngBase64 });
            break;
          }
          default:
            reply({});
            break;
        }
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    httpUrl: `http://127.0.0.1:${addr.port}`,
    createdContexts,
    seenAuthHeaders,
    largePng,
    close: async () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

test("browser network guard blocks file://, private IPs, and cloud metadata while allowing exact workspace preview prefix", async () => {
  assert.equal(isPrivateIpAddress("127.0.0.1"), true);
  assert.equal(isPrivateIpAddress("169.254.169.254"), true);
  assert.equal(isPrivateIpAddress("10.0.0.1"), true);
  assert.equal(isPrivateIpAddress("172.16.0.5"), true);
  assert.equal(isPrivateIpAddress("192.168.1.2"), true);
  assert.equal(isPrivateIpAddress("::1"), true);
  assert.equal(isPrivateIpAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIpAddress("93.184.216.34"), false);

  for (const forbidden of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "chrome://settings",
    "data:text/html,<h1>x</h1>",
  ]) {
    await assert.rejects(
      assertBrowserUrlAllowed(forbidden, { allowPrivateNetwork: true, isDocumentNavigation: true }),
      /安全拒绝/,
    );
  }

  // data: subresources remain allowed (inline CSS/images)
  await assertBrowserUrlAllowed("data:image/png;base64,AAAA", { allowPrivateNetwork: false, isDocumentNavigation: false });

  for (const privateUrl of [
    "http://127.0.0.1:8080/",
    "http://localhost:3000/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.1.2.3/",
    "http://[::1]:8000/",
    "http://metadata.google.internal/",
  ]) {
    await assert.rejects(
      assertBrowserUrlAllowed(privateUrl, { allowPrivateNetwork: false, isDocumentNavigation: true }),
      /安全拒绝/,
    );
  }

  // Exact workspace preview prefix is allowed even when allowPrivateNetwork=false, but wrong token/port is blocked
  const allowedPreview = { origin: "http://127.0.0.1:45678", pathPrefix: "/deadbeef" };
  await assertBrowserUrlAllowed("http://127.0.0.1:45678/deadbeef/dist/index.html", {
    allowPrivateNetwork: false,
    allowedPreview,
    isDocumentNavigation: true,
  });
  await assert.rejects(
    assertBrowserUrlAllowed("http://127.0.0.1:45678/wrongtoken/index.html", {
      allowPrivateNetwork: false,
      allowedPreview,
      isDocumentNavigation: true,
    }),
    /安全拒绝/,
  );
  await assert.rejects(
    assertBrowserUrlAllowed("http://127.0.0.1:45679/deadbeef/index.html", {
      allowPrivateNetwork: false,
      allowedPreview,
      isDocumentNavigation: true,
    }),
    /安全拒绝/,
  );
});

test("WorkspacePreviewServer serves workspace HTML/JS safely and blocks traversal, wrong tokens, and symlink escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-preview-srv-"));
  const workspace = join(root, "workspace");
  const secretOutside = join(root, "outside-secret.txt");
  await mkdir(join(workspace, "sub"), { recursive: true });
  await writeFile(join(workspace, "demo.html"), "<!doctype html><h1>Hello</h1><script src='./sub/app.js'></script>", "utf8");
  await writeFile(join(workspace, "sub", "app.js"), "console.log('ok');", "utf8");
  await writeFile(secretOutside, "TOP_SECRET_VALUE", "utf8");
  await symlink(secretOutside, join(workspace, "escape.html"));

  const preview = new WorkspacePreviewServer(workspace);
  try {
    const target = await preview.preparePreviewUrl("demo.html");
    assert.equal(target.relativePath, "demo.html");

    const htmlRes = await fetch(target.url);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    assert.match(await htmlRes.text(), /Hello/);

    const jsUrl = new URL("./sub/app.js", target.url);
    const jsRes = await fetch(jsUrl);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);

    // Wrong token prefix rejected
    const badTokenRes = await fetch(`${target.allowedPrefix.origin}/wrong-token/demo.html`);
    assert.equal(badTokenRes.status, 404);

    // POST rejected
    const postRes = await fetch(target.url, { method: "POST" });
    assert.equal(postRes.status, 405);

    // Symlink escape rejected both at prepare time and over HTTP
    await assert.rejects(preview.preparePreviewUrl("escape.html"), /符号链接/);
    const symHttp = await fetch(`${target.allowedPrefix.origin}${target.allowedPrefix.pathPrefix}/escape.html`);
    assert.equal(symHttp.status, 404);

    // Parent traversal rejected
    await assert.rejects(preview.preparePreviewUrl("../outside-secret.txt"), /超出工作区/);
    const travHttp = await fetch(`${target.allowedPrefix.origin}${target.allowedPrefix.pathPrefix}/..%2Foutside-secret.txt`);
    assert.equal(travHttp.status, 404);
  } finally {
    await preview.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("CdpBrowserManager remote mode sends auth token, isolates per-user BrowserContexts, decodes >64KB screenshots, and rejects local preview", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-remote-cdp-"));
  const userSpace = new UserSpace(join(root, "data"));
  const mockCdp = await startMockCdpServer("cdp-secret-123");
  const manager = new CdpBrowserManager({
    userSpace,
    config: {
      enabled: true,
      mode: "remote",
      cdpUrl: mockCdp.httpUrl,
      cdpAuthToken: "cdp-secret-123",
      allowPrivateNetwork: true,
    },
  });

  try {
    await userSpace.ensureHome("u_a");
    await userSpace.ensureHome("u_b");

    // Local workspace preview is explicitly rejected in remote mode
    await assert.rejects(manager.open("u_a", "scope-1", "demo.html"), /远程 CDP 浏览器模式/);

    // User A and User B each receive distinct isolated BrowserContexts
    const openedA = await manager.open("u_a", "scope-1", "http://127.0.0.1:9999/a");
    assert.equal(openedA.title, "Mock Remote Page");
    assert.equal(openedA.snapshot.elements[0]?.ref, "e1");

    await manager.open("u_b", "scope-1", "http://127.0.0.1:9999/b");
    assert.equal(mockCdp.createdContexts.length, 2);
    assert.notEqual(mockCdp.createdContexts[0], mockCdp.createdContexts[1]);
    assert.ok(mockCdp.seenAuthHeaders.every((h) => h === "Bearer cdp-secret-123"));

    // Large >64KB PNG screenshot decoded over 64-bit WebSocket frame and saved to user workspace
    const shot = await manager.screenshot("u_a", "scope-1", { filename: "remote-check.png" });
    assert.equal(shot.relativePath, "screenshots/remote-check.png");
    const savedBytes = await readFile(join(userSpace.workspace("u_a"), shot.relativePath));
    assert.equal(savedBytes.length, mockCdp.largePng.length);
    assert.ok(savedBytes.subarray(0, 8).equals(mockCdp.largePng.subarray(0, 8)));

    const evalRes = await manager.evaluate("u_a", "scope-1", "21 + 21");
    assert.equal(evalRes.resultText, "42");
  } finally {
    await manager.shutdown();
    await mockCdp.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("real headless Chromium previews local workspace HTML/JS, interacts via @eN refs, captures PNG, and integrates with PiService + deliver_file", async (t) => {
  const executable = detectBrowserExecutable();
  if (!executable) {
    t.skip("宿主机未安装 Chromium / Chrome，跳过真实浏览器端到端验证");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "di-real-browser-"));
  const dataDir = join(root, "data");
  const userSpace = new UserSpace(dataDir);
  const browser = new CdpBrowserManager({
    userSpace,
    config: {
      enabled: true,
      mode: "local",
      executablePath: executable,
      allowPrivateNetwork: false,
      persistProfile: false,
      idleTimeoutMs: 60_000,
    },
  });

  try {
    await userSpace.ensureHome("u_real");
    const ws = userSpace.workspace("u_real");
    await writeFile(
      join(ws, "app.js"),
      `document.getElementById("go").addEventListener("click", () => {
        const val = document.getElementById("name").value || "World";
        document.getElementById("result").textContent = "Hello " + val;
      });`,
      "utf8",
    );
    await writeFile(
      join(ws, "demo.html"),
      `<!doctype html>
      <html>
        <head><meta charset="utf-8"><title>Local Workspace Demo</title></head>
        <body style="font-family:sans-serif;padding:24px;">
          <h1>DI Preview</h1>
          <input id="name" placeholder="Your name" />
          <button id="go" type="button">Greet</button>
          <p id="result">Waiting</p>
          <script src="./app.js"></script>
        </body>
      </html>`,
      "utf8",
    );

    // 1. Open local workspace HTML via isolated preview server (allowPrivateNetwork=false still blocks other localhost/metadata!)
    const opened = await browser.open("u_real", "s1", "demo.html");
    assert.equal(opened.title, "Local Workspace Demo");
    assert.equal(opened.workspaceFile, "demo.html");
    assert.equal(opened.url, "workspace://demo.html");
    const inputRef = opened.snapshot.elements.find((e) => e.role === "textbox")?.ref;
    const btnRef = opened.snapshot.elements.find((e) => e.role === "button")?.ref;
    assert.ok(inputRef && btnRef, `expected textbox and button refs, got: ${JSON.stringify(opened.snapshot.elements)}`);

    // 2. Interact via @eN refs and verify relative app.js executed cleanly
    await browser.act("u_real", "s1", { action: "fill", ref: `@${inputRef}`, value: "DI Browser" });
    await browser.act("u_real", "s1", { action: "click", ref: `@${btnRef}` });
    const evalOut = await browser.evaluate("u_real", "s1", "document.getElementById('result').textContent");
    assert.equal(evalOut.resultText, "Hello DI Browser");

    // 3. Capture real PNG screenshot into ~/workspace/screenshots/
    const shot = await browser.screenshot("u_real", "s1", { fullPage: true, filename: "preview.png" });
    assert.equal(shot.relativePath, "screenshots/preview.png");
    const pngData = await readFile(join(ws, shot.relativePath));
    assert.deepEqual([...pngData.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.ok(shot.previewImage?.data.length);

    // 4. Verify file:// and cloud metadata remain hard-blocked even after preview server started
    await assert.rejects(browser.open("u_real", "s1", "file:///etc/passwd"), /安全拒绝/);
    await assert.rejects(browser.open("u_real", "s1", "http://169.254.169.254/latest/meta-data/"), /安全拒绝/);
  } finally {
    await browser.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("PiService injects browser_* tools per instance override, chains browser_screenshot -> deliver_file, and proxies remote browser across Worker IPC", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-pi-browser-loop-"));
  const dataDir = join(root, "data");
  const seenToolNamesByBot: Record<string, string[]> = {};
  let sawScreenshotImageInFollowup = false;
  let currentBotTag = "off-bot";
  let turnSeq = 0;

  // Mock OpenAI server driving browser_open -> browser_screenshot -> deliver_file
  const openaiServer = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      tools?: Array<{ function?: { name?: string } }>;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean);
    seenToolNamesByBot[currentBotTag] = toolNames;
    const messages = body.messages ?? [];
    if (JSON.stringify(messages).includes("data:image/png;base64,")) {
      sawScreenshotImageInFollowup = true;
    }
    turnSeq += 1;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const toolCall = (id: string, name: string, args: Record<string, unknown>) => {
      send({
        id: `c-${turnSeq}`,
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-vision",
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: null,
        }],
      });
      send({
        id: `c-${turnSeq}`,
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-vision",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    };
    const finishText = (text: string) => {
      send({
        id: `c-${turnSeq}`,
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-vision",
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      });
      send({
        id: `c-${turnSeq}`,
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-vision",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const toolMsgs = messages.filter((m) => m.role === "tool");
    if (currentBotTag === "on-bot" || currentBotTag === "worker-bot") {
      if (toolMsgs.length === 0) {
        toolCall("call_1", "browser_open", { url: "demo.html" });
        return;
      }
      if (toolMsgs.length === 1) {
        toolCall("call_2", "browser_screenshot", { filename: "shot.png" });
        return;
      }
      if (toolMsgs.length === 2) {
        toolCall("call_3", "deliver_file", { path: "screenshots/shot.png" });
        return;
      }
    }
    finishText("all-done");
  });
  openaiServer.listen(0, "127.0.0.1");
  await once(openaiServer, "listening");
  const addr = openaiServer.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const stubCalls: string[] = [];
  const makeStubBrowser = (space: UserSpace): BrowserPort => ({
    async open(_u, _s, target) {
      stubCalls.push(`open:${target}`);
      return {
        url: `workspace://${target}`,
        title: "Stub Demo",
        workspaceFile: target,
        snapshot: {
          url: `workspace://${target}`,
          title: "Stub Demo",
          scroll: { y: 0, viewportHeight: 800, documentHeight: 800 },
          elements: [{ ref: "e1", role: "button", name: "Run" }],
          textExcerpt: "Stub body",
          truncated: false,
          formatted: "页面标题：Stub Demo\n[@e1] button \"Run\"",
        },
      };
    },
    async snapshot() {
      throw new Error("unused");
    },
    async act() {
      throw new Error("unused");
    },
    async screenshot(userId, _s, opts) {
      stubCalls.push(`screenshot:${opts?.filename ?? "auto"}`);
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
        "base64",
      );
      const saved = await space.writeWorkspaceFile(userId, "screenshots/shot.png", png);
      return {
        url: "workspace://demo.html",
        title: "Stub Demo",
        relativePath: saved.relativePath,
        bytes: saved.size,
        width: 1280,
        height: 800,
        fullPage: false,
        previewImage: { data: png.toString("base64"), mimeType: "image/png" },
      };
    },
    async evaluate() {
      throw new Error("unused");
    },
    async closeUser() { /* noop */ },
    async shutdown() { /* noop */ },
  });

  try {
    // 1. Single-process PiService: instance browserEnabled=false vs browserEnabled=true + deliver_file chain
    const spaceForStub = new UserSpace(dataDir);
    const service = new PiService({
      dataDir,
      browser: { enabled: false },
      browserPort: makeStubBrowser(spaceForStub),
      resolveInstanceProfile: (_p, instanceId) =>
        instanceId === "on-bot" ? { browserEnabled: true } : { browserEnabled: false },
    });

    try {
      await service.config.setGlobalCustomProvider({
        id: "mock",
        protocol: "openai-completions",
        baseUrl,
        models: [{ id: "mock-vision", input: ["text", "image"] }],
      });
      await service.config.setGlobalApiKey("mock", "sk-test");
      await service.config.setGlobalDefaultModel("mock/mock-vision");

      await service.handleChannelMessage({
        type: "text",
        platform: "feishu",
        channelInstanceId: "off-bot",
        platformUserId: "ou_1",
        text: "/init alice",
      });
      currentBotTag = "off-bot";
      await service.handleChannelMessage({
        type: "text",
        platform: "feishu",
        channelInstanceId: "off-bot",
        platformUserId: "ou_1",
        text: "hello",
      });
      assert.ok(!seenToolNamesByBot["off-bot"]?.includes("browser_open"), "browser tools must NOT be injected when disabled");

      await service.handleChannelMessage({
        type: "text",
        platform: "feishu",
        channelInstanceId: "on-bot",
        platformUserId: "ou_2",
        text: "/init bob",
      });
      currentBotTag = "on-bot";
      const onReply = await service.handleChannelMessage({
        type: "text",
        platform: "feishu",
        channelInstanceId: "on-bot",
        platformUserId: "ou_2",
        text: "预览 demo.html 并截图发给我",
      });
      assert.ok(seenToolNamesByBot["on-bot"]?.includes("browser_open"));
      assert.ok(seenToolNamesByBot["on-bot"]?.includes("browser_screenshot"));
      assert.deepEqual(stubCalls, ["open:demo.html", "screenshot:shot.png"]);
      assert.equal(sawScreenshotImageInFollowup, true, "vision model should receive screenshot image inline");
      // Unified deliver_file confirmation card triggered!
      assert.equal(onReply.interaction?.type, "confirmation");
      assert.match(onReply.text, /screenshots\/shot\.png/);
    } finally {
      await service.shutdown();
    }

    // 2. Multi-process Worker IPC with control-plane browser callback + userSpace.writeWorkspaceFile across process boundary
    const workerDataDir = join(root, "worker-data");
    const workerUserSpace = new UserSpace(workerDataDir);
    stubCalls.length = 0;
    let workerServiceRef!: PiService;
    const workerStubBrowser: BrowserPort = {
      async open(_u, _s, target) {
        stubCalls.push(`worker-open:${target}`);
        return {
          url: `workspace://${target}`,
          title: "Worker Remote Stub",
          snapshot: {
            url: `workspace://${target}`,
            title: "Worker Remote Stub",
            scroll: { y: 0, viewportHeight: 800, documentHeight: 800 },
            elements: [],
            textExcerpt: "ok",
            truncated: false,
            formatted: "Worker Remote Stub",
          },
        };
      },
      async snapshot() { throw new Error("unused"); },
      async act() { throw new Error("unused"); },
      async screenshot(userId) {
        stubCalls.push("worker-screenshot");
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
          "base64",
        );
        // Writes back INTO the isolated Worker process via UserSpaceDriver.writeWorkspaceFile without deadlocking!
        const saved = await workerServiceRef.userSpace.writeWorkspaceFile(userId, "screenshots/shot.png", png);
        return {
          url: "workspace://demo.html",
          title: "Worker Remote Stub",
          relativePath: saved.relativePath,
          bytes: saved.size,
          width: 1280,
          height: 800,
          fullPage: false,
        };
      },
      async evaluate() { throw new Error("unused"); },
      async closeUser() { /* noop */ },
      async shutdown() { /* noop */ },
    };

    workerServiceRef = new PiService({
      dataDir: workerDataDir,
      browser: { enabled: true, mode: "remote", cdpUrl: "http://127.0.0.1:9222" },
      browserPort: workerStubBrowser,
      osUserIsolation: {
        settings: {
          mode: "os-user",
          userPrefix: "di_",
          homeBaseDir: join(workerDataDir, "homes"),
          group: "di-users",
          shell: "/bin/bash",
        },
        execArgs: [process.execPath, WORKER_CLI],
        customSpawnResolver: createSubprocessWorkerSpawnResolver({
          userSpace: workerUserSpace,
          execArgs: [process.execPath, WORKER_CLI],
        }),
      },
    });

    try {
      await workerServiceRef.config.setGlobalCustomProvider({
        id: "mock",
        protocol: "openai-completions",
        baseUrl,
        models: [{ id: "mock-vision", input: ["text", "image"] }],
      });
      await workerServiceRef.config.setGlobalApiKey("mock", "sk-test");
      await workerServiceRef.config.setGlobalDefaultModel("mock/mock-vision");

      await workerServiceRef.handleChannelMessage({
        type: "text",
        platform: "feishu",
        channelInstanceId: "worker-bot",
        platformUserId: "ou_w",
        text: "/init carol",
      });
      currentBotTag = "worker-bot";
      const reply = await workerServiceRef.handleChannelMessage({
        type: "text",
        platform: "feishu",
        channelInstanceId: "worker-bot",
        platformUserId: "ou_w",
        text: "截屏发给我",
      });
      assert.deepEqual(stubCalls, ["worker-open:demo.html", "worker-screenshot"]);
      assert.equal(reply.interaction?.type, "confirmation");
      assert.match(reply.text, /screenshots\/shot\.png/);
    } finally {
      await workerServiceRef.shutdown();
    }
  } finally {
    openaiServer.closeAllConnections?.();
    await new Promise<void>((resolveClose) => openaiServer.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});
