import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const binary = resolve(root, process.platform === "win32" ? "dist/di.exe" : "dist/di");
const dataDir = mkdtempSync(join(tmpdir(), "di-binary-smoke-"));
const env = { ...process.env, PI_SERVICE_DATA_DIR: dataDir };

function run(args, expectedStatus = 0) {
  const result = spawnSync(binary, args, { cwd: dataDir, env, encoding: "utf8" });
  if (result.status !== expectedStatus) {
    throw new Error(`di ${args.join(" ")} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

try {
  if (!run(["--help"]).includes("daemon")) throw new Error("binary help does not contain daemon command");
  const user = run(["user"]);
  const home = user.match(/^家目录：(.+)$/m)?.[1];
  if (!home) throw new Error("could not resolve binary smoke user home");
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      smoke: {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        models: [{
          id: "smoke-model",
          name: "Smoke Model",
          reasoning: false,
          input: ["text"],
          contextWindow: 8192,
          maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
    smoke: { type: "api_key", key: "binary-smoke-only" },
  }));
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
  if (!run(["ask", "--no-session", "/help"]).includes("binary-smoke")) {
    throw new Error("compiled executable did not load the external TypeScript extension");
  }
  if (!run(["ask", "--no-session", "!printf binary-shell-ok"]).includes("binary-shell-ok")) {
    throw new Error("compiled executable direct shell smoke failed");
  }
  const settingsPath = join(agentDir, "settings.json");
  if (readFileSync(settingsPath, "utf8").length === 0) throw new Error("settings file was not initialized");
  console.log("Bun single-executable smoke passed");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
