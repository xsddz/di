import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  // doctor auto-loads {dataDir}/config/daemon.env without explicit --env-file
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

  // 3. Verify scripts/install.sh offline --from installation using the compiled binary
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
  console.log("Bun single-executable smoke passed");
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
