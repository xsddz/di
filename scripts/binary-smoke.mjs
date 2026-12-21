import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const builtBinary = resolve(root, process.platform === "win32" ? "dist/di.exe" : "dist/di");
const workRoot = mkdtempSync(join(tmpdir(), "di-binary-smoke-"));
const dataDir = join(workRoot, "data");
const isolatedHome = join(workRoot, "home");
const isolatedBinDir = join(workRoot, "isolated-bin");
const binary = join(isolatedBinDir, process.platform === "win32" ? "di.exe" : "di");
mkdirSync(dataDir, { recursive: true });
mkdirSync(isolatedHome, { recursive: true });
mkdirSync(isolatedBinDir, { recursive: true });
// 拷贝到干净目录运行，模拟目标机器 /usr/local/bin/di（旁边无任何 node_modules 或旁挂资源）
copyFileSync(builtBinary, binary);
chmodSync(binary, 0o755);

const env = {
  ...process.env,
  HOME: isolatedHome,
  PI_SERVICE_DATA_DIR: dataDir,
};
delete env.PI_PACKAGE_DIR;

function run(args, options = {}) {
  const { expectedStatus = 0, input } = options;
  const result = spawnSync(binary, args, { cwd: dataDir, env, encoding: "utf8", input });
  if (result.status !== expectedStatus) {
    throw new Error(`di ${args.join(" ")} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function startMockOpenAiServer() {
  let sawImageInToolFollowup = false;
  let sawImageOmitted = false;

  const server = createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyRaw = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(bodyRaw);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const last = messages[messages.length - 1];
      const serialized = JSON.stringify(messages);
      if (serialized.includes("Image omitted")) sawImageOmitted = true;
      if (serialized.includes("data:image/png;base64,")) sawImageInToolFollowup = true;

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const sendText = (text) => {
        res.write(sseChunk({
          id: "chatcmpl-smoke",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: body.model || "smoke-model",
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
        }));
        res.write(sseChunk({
          id: "chatcmpl-smoke",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: body.model || "smoke-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }));
        res.write("data: [DONE]\n\n");
        res.end();
      };

      const lastText = typeof last?.content === "string"
        ? last.content
        : Array.isArray(last?.content)
          ? last.content.map((b) => (typeof b?.text === "string" ? b.text : "")).join(" ")
          : "";

      if (last?.role === "user" && lastText.includes("READ_SMOKE_IMAGE")) {
        res.write(sseChunk({
          id: "chatcmpl-tool",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: body.model || "smoke-model",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: "call_read_img_1",
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ path: "pixel.png" }) },
              }],
            },
            finish_reason: null,
          }],
        }));
        res.write(sseChunk({
          id: "chatcmpl-tool",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: body.model || "smoke-model",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
        }));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (last?.role === "tool" || messages.some((m) => m.role === "tool")) {
        sendText("image-read-ok");
        return;
      }

      sendText("smoke-reply-ok");
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  return {
    baseUrl,
    getImageState: () => ({ sawImageInToolFollowup, sawImageOmitted }),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** 启动独立剥离环境后的 `di _worker`，端到端验证编译二进制里的全部会话/导出/导入/图片/OAuth 能力 */
async function runCompiledWorkerSmoke(baseUrl) {
  const workerHome = join(workRoot, "worker-home");
  mkdirSync(join(workerHome, "workspace"), { recursive: true });
  // 写入真实 1x1 PNG 供 read 工具 + photon_rs_bg.wasm 缩放链路验证
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  );
  writeFileSync(join(workerHome, "workspace", "pixel.png"), png1x1);

  // 模拟 Linux os-user 降权 Worker 的极简环境变量（不含 PI_PACKAGE_DIR / node_modules）
  const child = spawn(binary, ["_worker"], {
    cwd: workerHome,
    env: {
      HOME: workerHome,
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TERM: "xterm-256color",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrLines = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) stderrLines.push(line.trim());
    }
  });

  let reqSeq = 0;
  const pending = new Map();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.kind === "res") {
        const entry = pending.get(msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error?.message || "worker rpc failed"));
      } else if (msg.kind === "event") {
        const entry = pending.get(msg.requestId);
        entry?.onEvent?.(msg.event, msg.payload);
      } else if (msg.kind === "callback_req") {
        const entry = pending.get(msg.requestId);
        Promise.resolve()
          .then(() => {
            if (!entry?.onCallback) throw new Error(`unhandled callback ${msg.callback}`);
            return entry.onCallback(msg.callback, msg.payload);
          })
          .then((result) => {
            child.stdin.write(`${JSON.stringify({ kind: "callback_res", id: msg.id, ok: true, result })}\n`);
          })
          .catch((error) => {
            child.stdin.write(`${JSON.stringify({
              kind: "callback_res",
              id: msg.id,
              ok: false,
              error: { message: error instanceof Error ? error.message : String(error) },
            })}\n`);
          });
      }
    }
  });

  let workerExitedError = null;
  const rejectAllPending = (err) => {
    workerExitedError = err;
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };
  child.once("error", (err) => rejectAllPending(new Error(`compiled worker spawn error: ${err.message}`)));
  child.once("exit", (code, signal) => {
    rejectAllPending(new Error(`compiled worker exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`));
  });

  const call = (method, params = {}, hooks = {}) => {
    if (workerExitedError) return Promise.reject(workerExitedError);
    return new Promise((resolveCall, rejectCall) => {
      const id = `smoke_${++reqSeq}`;
      pending.set(id, { resolve: resolveCall, reject: rejectCall, ...hooks });
      child.stdin.write(`${JSON.stringify({ kind: "req", id, method, params })}\n`);
    });
  };

  const scope = { kind: "direct", id: "smoke-chat" };
  try {
    await call("init", {
      userId: "u_smoke",
      homeDir: workerHome,
      sessionMode: "persistent",
      virtualGlobal: {
        version: "v1",
        defaultModel: "smoke-mock/smoke-vision",
        providers: {
          "smoke-mock": {
            api: "openai-completions",
            baseUrl,
            models: [
              {
                id: "smoke-vision",
                name: "Smoke Vision",
                input: ["text", "image"],
                contextWindow: 32768,
                maxTokens: 2048,
              },
              {
                id: "smoke-fast",
                name: "Smoke Fast",
                input: ["text"],
                contextWindow: 32768,
                maxTokens: 2048,
              },
            ],
          },
        },
        proxiedProviders: ["smoke-mock"],
        proxyToken: "smoke-proxy-token",
      },
    });

    await call("userSpace.ensureHome");

    // 1. 首轮对话（持久化 session.jsonl）
    const chat1 = await call("runtime.chat", { scope, text: "hello smoke" });
    if (!chat1.text?.includes("smoke-reply-ok")) {
      throw new Error(`compiled worker chat1 unexpected: ${JSON.stringify(chat1)}`);
    }

    // 2. 第二轮触发 read 工具读 pixel.png，验证 photon_rs_bg.wasm 在单文件二进制内真实工作
    const chat2 = await call("runtime.chat", { scope, text: "READ_SMOKE_IMAGE" });
    if (!chat2.text?.includes("image-read-ok")) {
      throw new Error(`compiled worker image read chat unexpected: ${JSON.stringify(chat2)}`);
    }

    // 3. 验证 /export HTML（核心回归：此前在单文件二进制下因缺 export-html/template.html + theme/*.json 必报 ENOENT）
    const htmlExport = await call("runtime.exportSession", { scope, outputPath: "exports/smoke.html", format: "html" });
    const htmlContent = readFileSync(htmlExport.path, "utf8");
    if (!htmlContent.includes("<html") || !htmlContent.includes("--exportPageBg") || htmlContent.length < 10_000) {
      throw new Error(`compiled worker HTML export content invalid (len=${htmlContent.length})`);
    }

    // 4. 验证 /export JSONL + /import
    const jsonlExport = await call("runtime.exportSession", { scope, outputPath: "exports/smoke.jsonl", format: "jsonl" });
    const jsonlContent = readFileSync(jsonlExport.path, "utf8");
    if (!jsonlContent.includes('"type":"session"')) {
      throw new Error("compiled worker JSONL export missing session header");
    }

    // 5. 验证 /session、/model、/thinking、/settings、/scoped-models、/clone、/fork、/tree、/resume、/import
    const stats = await call("runtime.getSessionStats", { scope });
    if (!stats.sessionId || stats.totalMessages < 2) {
      throw new Error(`compiled worker session stats unexpected: ${JSON.stringify(stats)}`);
    }
    const models = await call("runtime.listModels", { scope });
    if (!models.some((m) => m.provider === "smoke-mock" && m.id === "smoke-vision")) {
      throw new Error(`compiled worker listModels missing smoke model: ${JSON.stringify(models)}`);
    }
    await call("runtime.getThinking", { scope });
    const settingsBefore = await call("runtime.getSafeSettings", { scope });
    const settingsAfter = await call("runtime.setSafeSetting", { scope, key: "autoCompact", enabled: !settingsBefore.autoCompact });
    if (settingsAfter.autoCompact === settingsBefore.autoCompact) {
      throw new Error("compiled worker setSafeSetting did not toggle autoCompact");
    }
    const switched = await call("runtime.switchModel", { scope, provider: "smoke-mock", modelId: "smoke-fast", persist: false });
    if (switched.id !== "smoke-fast") {
      throw new Error(`compiled worker switchModel unexpected: ${JSON.stringify(switched)}`);
    }
    await call("runtime.switchModel", { scope, provider: "smoke-mock", modelId: "smoke-vision", persist: false });
    const modelScope = await call("runtime.setModelScope", { scope, modelRefs: ["smoke-mock/smoke-vision"], persist: true });
    if (modelScope.allEnabled || modelScope.models.filter((m) => m.enabled).length !== 1) {
      throw new Error(`compiled worker setModelScope did not apply scope: ${JSON.stringify(modelScope)}`);
    }

    await call("runtime.cloneSession", { scope });
    const forkPoints = await call("runtime.listForkPoints", { scope });
    if (forkPoints.length === 0) throw new Error("compiled worker listForkPoints empty");
    await call("runtime.forkSession", { scope, entryId: forkPoints[0].entryId });
    const sessions = await call("runtime.listSessions", { scope });
    if (sessions.length < 2) throw new Error(`compiled worker listSessions expected >=2, got ${sessions.length}`);
    await call("runtime.resumeSession", { scope, sessionId: sessions[0].id });
    const treePoints = await call("runtime.listTreePoints", { scope });
    if (treePoints.length < 2) throw new Error("compiled worker listTreePoints too short");
    const targetNode = treePoints.find((p) => !p.current);
    if (targetNode) {
      await call("runtime.navigateTree", { scope, entryId: targetNode.entryId, options: { summarize: false } });
    }
    const imported = await call("runtime.importSession", { scope, inputPath: "exports/smoke.jsonl" });
    if (!imported.id) throw new Error("compiled worker importSession failed");

    // 6. 验证 OAuth 静态注册（registerBunOAuthFlows）：启动 anthropic OAuth 应发出 authorize URL 而非报模块缺失
    const loginMethods = await call("runtime.listLoginMethods", { scope });
    if (!loginMethods.some((m) => m.providerId === "anthropic" && m.type === "oauth")) {
      throw new Error("compiled worker missing anthropic oauth login method");
    }
    const authEvents = [];
    let oauthPromptCount = 0;
    try {
      await call(
        "runtime.login",
        { scope, providerId: "anthropic", type: "oauth" },
        {
          onEvent: (event, payload) => {
            if (event === "auth.event") authEvents.push(payload);
          },
          onCallback: async (_cb, payload) => {
            oauthPromptCount += 1;
            if (payload?.type === "select" && Array.isArray(payload.options)) {
              const copyCode = payload.options.find((opt) => (opt.id ?? opt.value) === "copy_code") ?? payload.options[0];
              const chosen = copyCode?.id ?? copyCode?.value;
              if (chosen) return chosen;
            }
            throw new Error("smoke-oauth-cancel");
          },
        },
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (oauthPromptCount === 0 || (!msg.includes("smoke-oauth-cancel") && !msg.includes("已取消"))) {
        throw new Error(`compiled worker OAuth flow failed before prompt (missing bun-oauth?): ${msg}`);
      }
    }
    const sawAuthUrl = authEvents.some((e) => typeof e?.url === "string" && e.url.startsWith("https://claude.ai/oauth/authorize"));
    if (oauthPromptCount < 1 || !sawAuthUrl) {
      throw new Error(`compiled worker OAuth did not emit authorize URL / reach prompt: ${JSON.stringify(authEvents)}`);
    }

    // 验证 pi runtime assets 确实释放到了 worker 私有目录而非依赖二进制旁目录
    const cacheDir = join(workerHome, ".cache", "di", "pi-runtime");
    if (!existsSync(cacheDir)) {
      throw new Error(`expected pi-runtime assets cache in worker home: ${cacheDir}`);
    }

    await call("shutdown").catch(() => undefined);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nworker stderr:\n${stderrLines.join("\n")}`);
  } finally {
    child.kill("SIGTERM");
  }
}

try {
  const help = run(["--help"]);
  if (
    !help.includes("setup") ||
    !help.includes("service") ||
    !help.includes("daemon") ||
    !help.includes("init") ||
    !help.includes("doctor") ||
    !help.includes("channel")
  ) {
    throw new Error("binary help does not contain setup, service, init, doctor, channel, and daemon commands");
  }

  // Verify di service install --print works from compiled executable
  const printedService = run(["service", "install", "--print", "--data-dir", dataDir]);
  if (!printedService.includes(dataDir) || !printedService.includes("daemon")) {
    throw new Error(`binary service install --print output unexpected:\n${printedService}`);
  }

  // 1. Standalone init + multi-bot channel CLI + global provider/auth/default model + auto-loaded doctor
  run(["init", "--data-dir", dataDir]);
  run([
    "--data-dir", dataDir,
    "admin", "provider", "add", "smoke", "http://127.0.0.1:9/v1",
    "--protocol", "openai-completions",
    "--models", "smoke-model",
  ]);
  run(
    ["--data-dir", dataDir, "admin", "auth", "set", "smoke", "--stdin"],
    { input: "binary-smoke-only\n" },
  );
  run(["--data-dir", dataDir, "admin", "model", "default", "smoke/smoke-model"]);
  run(
    ["--data-dir", dataDir, "channel", "feishu", "auth", "default", "--app-id", "cli_smoke", "--secret-stdin"],
    { input: "sec_smoke\n" },
  );
  run(
    [
      "--data-dir", dataDir, "channel", "feishu", "add", "reviewer",
      "--description", "Smoke Reviewer",
      "--group-mode", "mention",
      "--default-model", "smoke/smoke-model",
      "--app-id", "cli_reviewer", "--secret-stdin",
    ],
    { input: "sec_reviewer\n" },
  );
  const channelList = run(["--data-dir", dataDir, "channel", "feishu", "list"]);
  if (!channelList.includes("default") || !channelList.includes("reviewer")) {
    throw new Error(`binary channel list missing expected instances:\n${channelList}`);
  }
  const doctorOut = run(["doctor", "--data-dir", dataDir]);
  if (!doctorOut.includes("检查通过")) {
    throw new Error(`binary doctor did not pass:\n${doctorOut}`);
  }

  // 2. Verify di info, user home, external TypeScript extension loading, and direct shell
  const infoOut = run(["info", "--data-dir", dataDir]);
  if (!infoOut.includes(dataDir) || !infoOut.includes("独立单文件")) {
    throw new Error(`binary info output unexpected:\n${infoOut}`);
  }
  run(["ask", "--data-dir", dataDir, "--no-session", "/help"]);
  const homesDir = join(dataDir, "homes");
  const homeEntries = readdirSync(homesDir);
  if (homeEntries.length === 0) throw new Error("could not resolve binary smoke user home");
  const home = join(homesDir, homeEntries[0]);
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(join(agentDir, "extensions", "binary-smoke.ts"), `
import { Type } from "typebox";
export default function (pi) {
  pi.registerTool({
    name: "binary_runtime_import",
    label: "Binary runtime import",
    description: "Verify external extension runtime package imports",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} })
  });
  pi.registerCommand("binary-smoke", {
    description: "External TypeScript extension loaded by the compiled executable",
    handler: async () => {}
  });
}
`);
  if (!run(["ask", "--data-dir", dataDir, "--no-session", "/help"]).includes("binary-smoke")) {
    throw new Error("compiled executable did not load the external TypeScript extension");
  }
  if (!run(["ask", "--data-dir", dataDir, "--no-session", "!printf binary-shell-ok"]).includes("binary-shell-ok")) {
    throw new Error("compiled executable direct shell smoke failed");
  }
  const settingsPath = join(agentDir, "settings.json");
  if (readFileSync(settingsPath, "utf8").length === 0) throw new Error("settings file was not initialized");

  // 3. Verify compiled standalone binary end-to-end: /export HTML & JSONL, /import, photon wasm image read,
  //    OAuth bundled flow registration, and full session/model/settings lifecycle inside isolated _worker
  const mockServer = await startMockOpenAiServer();
  try {
    await runCompiledWorkerSmoke(mockServer.baseUrl);
    const imgState = mockServer.getImageState();
    if (imgState.sawImageOmitted || !imgState.sawImageInToolFollowup) {
      throw new Error(`compiled binary read tool image processing failed (photon_rs_bg.wasm): ${JSON.stringify(imgState)}`);
    }
  } finally {
    await mockServer.close();
  }

  // 4. Verify scripts/install.sh offline --from installation using the compiled binary
  const installDir = join(dataDir, "bin-install");
  const installRes = spawnSync(
    "sh",
    [resolve(root, "scripts/install.sh"), "--from", binary, "--install-dir", installDir, "--no-setup"],
    { cwd: dataDir, env, encoding: "utf8" },
  );
  if (installRes.status !== 0) {
    throw new Error(`install.sh --from failed (${installRes.status})\n${installRes.stdout}\n${installRes.stderr}`);
  }
  const installedVersion = spawnSync(join(installDir, "di"), ["--version"], { encoding: "utf8" });
  if (installedVersion.status !== 0 || !installedVersion.stdout.trim()) {
    throw new Error(`installed binary --version failed\n${installedVersion.stdout}\n${installedVersion.stderr}`);
  }
  console.log("Bun single-executable smoke passed (CLI + Worker + HTML/JSONL export + import + photon wasm + OAuth)");
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
