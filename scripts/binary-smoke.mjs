import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const binary = resolve(root, process.platform === "win32" ? "dist/di.exe" : "dist/di");
const dataDir = mkdtempSync(join(tmpdir(), "di-binary-smoke-"));
const env = { ...process.env, PI_SERVICE_DATA_DIR: dataDir };

function run(args, options = {}) {
  const { expectedStatus = 0, input } = options;
  const result = spawnSync(binary, args, { cwd: dataDir, env, encoding: "utf8", input });
  if (result.status !== expectedStatus) {
    throw new Error(`di ${args.join(" ")} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

try {
  const help = run(["--help"]);
  if (!help.includes("daemon") || !help.includes("init") || !help.includes("doctor")) {
    throw new Error("binary help does not contain init, doctor, and daemon commands");
  }

  // 1. Standalone init + global provider/auth/default model + doctor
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
  const envFile = join(dataDir, "config", "daemon.env");
  writeFileSync(envFile, "FEISHU_DEFAULT_APP_ID=cli_smoke\nFEISHU_DEFAULT_APP_SECRET=sec_smoke\n", { mode: 0o600 });
  const doctorOut = run(["doctor", "--data-dir", dataDir, "--env-file", envFile]);
  if (!doctorOut.includes("检查通过")) {
    throw new Error(`binary doctor did not pass:\n${doctorOut}`);
  }

  // 2. Verify user home, external TypeScript extension loading, and direct shell
  const user = run(["user", "--data-dir", dataDir]);
  const home = user.match(/^家目录：(.+)$/m)?.[1];
  if (!home) throw new Error("could not resolve binary smoke user home");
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
  console.log("Bun single-executable smoke passed");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
