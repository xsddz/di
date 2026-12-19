import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cwd = new URL("../../..", import.meta.url).pathname;

async function runCli(
  args: string[],
  options: { input?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["apps/di/dist/main.js", ...args], {
      cwd,
      env: { ...process.env, ...options.env },
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ exitCode, stdout: stdout.trim(), stderr: stderr.trim() }));
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

test("standalone deployment workflow: init -> admin model/provider/auth -> doctor passes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-deploy-e2e-"));
  const cleanEnv = {
    PI_SERVICE_DATA_DIR: undefined,
    FEISHU_DEFAULT_APP_ID: undefined,
    FEISHU_DEFAULT_APP_SECRET: undefined,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
  };
  try {
    // 1. Initialize deployment directory using --data-dir
    const init = await runCli(["init", "--data-dir", dataDir], { env: cleanEnv });
    assert.equal(init.exitCode, 0, init.stderr);
    assert.match(init.stdout, /初始化完成/);
    const serviceJson = JSON.parse(await readFile(join(dataDir, "config/service.json"), "utf-8")) as {
      channels: { feishu: { instances: { default: { enabled: boolean } } } };
    };
    assert.equal(serviceJson.channels.feishu.instances.default.enabled, true);

    // 2. Doctor fails before models and Feishu credentials are configured
    const doctorBefore = await runCli(["doctor", "--data-dir", dataDir, "--json"], { env: cleanEnv });
    assert.equal(doctorBefore.exitCode, 1);
    const beforeReport = JSON.parse(doctorBefore.stdout) as { ok: boolean; checks: Array<{ name: string; status: string }> };
    assert.equal(beforeReport.ok, false);
    assert.equal(beforeReport.checks.find((c) => c.name === "global-models")?.status, "error");
    assert.equal(beforeReport.checks.find((c) => c.name === "feishu:default")?.status, "error");

    // 3. Configure custom global provider, global API key via --stdin, and global default model
    const addProvider = await runCli([
      "--data-dir", dataDir,
      "admin", "provider", "add", "corp-gw", "https://gw.example.com/v1",
      "--protocol", "openai-completions",
      "--models", "gpt-5.4,glm-5.3",
      "--reasoning", "--vision",
    ], { env: cleanEnv });
    assert.equal(addProvider.exitCode, 0, addProvider.stderr);
    assert.match(addProvider.stdout, /已保存全局供应商：corp-gw/);

    const setAuth = await runCli(
      ["--data-dir", dataDir, "admin", "auth", "set", "corp-gw", "--stdin"],
      { input: "sk-corp-test-key\n", env: cleanEnv },
    );
    assert.equal(setAuth.exitCode, 0, setAuth.stderr);
    assert.match(setAuth.stdout, /已保存全局 API Key：corp-gw（当前可用模型：2 个）/);
    assert.doesNotMatch(setAuth.stdout, /sk-corp-test-key/);

    const setDefault = await runCli(
      ["--data-dir", dataDir, "admin", "model", "default", "corp-gw/gpt-5.4"],
      { env: cleanEnv },
    );
    assert.equal(setDefault.exitCode, 0, setDefault.stderr);
    assert.match(setDefault.stdout, /corp-gw\/gpt-5\.4（凭据已就绪）/);

    // 4. Write daemon.env and verify doctor passes
    const envFile = join(dataDir, "config/daemon.env");
    await writeFile(envFile, [
      `PI_SERVICE_DATA_DIR=${dataDir}`,
      "FEISHU_DEFAULT_APP_ID=cli_test_app",
      "FEISHU_DEFAULT_APP_SECRET=sec_test_app",
    ].join("\n"), { mode: 0o600 });

    const doctorAfter = await runCli(
      ["doctor", "--data-dir", dataDir, "--env-file", envFile, "--json"],
      { env: cleanEnv },
    );
    assert.equal(doctorAfter.exitCode, 0, doctorAfter.stdout + doctorAfter.stderr);
    const afterReport = JSON.parse(doctorAfter.stdout) as { ok: boolean; checks: Array<{ name: string; status: string }> };
    assert.equal(afterReport.ok, true);
    assert.equal(afterReport.checks.find((c) => c.name === "global-models")?.status, "ok");
    assert.equal(afterReport.checks.find((c) => c.name === "feishu:default")?.status, "ok");

    // 5. Verify --data-dir also works on user and ask commands
    const userCmd = await runCli(["user", "--data-dir", dataDir], { env: cleanEnv });
    assert.equal(userCmd.exitCode, 0, userCmd.stderr);
    assert.match(userCmd.stdout, new RegExp(dataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const askModel = await runCli(["ask", "--data-dir", dataDir, "--no-session", "/model"], { env: cleanEnv });
    assert.equal(askModel.exitCode, 0, askModel.stderr);
    assert.match(askModel.stdout, /corp-gw\/gpt-5\.4/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("di admin auto-loads daemon.env and CLI version matches package manifests", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "di-admin-env-"));
  const cleanEnv = {
    PI_SERVICE_DATA_DIR: undefined,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
  };
  try {
    const init = await runCli(["init", "--data-dir", dataDir], { env: cleanEnv });
    assert.equal(init.exitCode, 0, init.stderr);

    // Put OPENAI_API_KEY only inside {dataDir}/config/daemon.env
    await writeFile(join(dataDir, "config/daemon.env"), "OPENAI_API_KEY=sk-from-daemon-env\n", { mode: 0o600 });

    const modelList = await runCli(["--data-dir", dataDir, "admin", "model", "list"], { env: cleanEnv });
    assert.equal(modelList.exitCode, 0, modelList.stderr);
    assert.match(modelList.stdout, /openai/);

    // Verify single-source version alignment across CLI output and package manifests
    const versionOut = await runCli(["--version"], { env: cleanEnv });
    assert.equal(versionOut.exitCode, 0, versionOut.stderr);
    const rootPkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf-8")) as { version: string };
    const appPkg = JSON.parse(await readFile(join(cwd, "apps/di/package.json"), "utf-8")) as { version: string };
    const corePkg = JSON.parse(await readFile(join(cwd, "packages/core/package.json"), "utf-8")) as { version: string };
    assert.equal(versionOut.stdout, rootPkg.version);
    assert.equal(appPkg.version, rootPkg.version);
    assert.equal(corePkg.version, rootPkg.version);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
