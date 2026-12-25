import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  readSavedDefaultDataDir,
  resolveEffectiveDataDir,
  saveDefaultDataDir,
} from "../src/config/cli-defaults.js";
import {
  loadServiceConfig,
  mutateFeishuInstanceConfig,
  mutateIsolationConfig,
} from "../src/config/service-config.js";
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveDaemonExecArgs,
  resolveServiceTarget,
} from "../src/service/service-manager.js";
import {
  isLikelyPrivateBaseUrl,
  runSetupWizard,
  type SetupPrompter,
} from "../src/commands/setup.js";
import {
  collectInstallInventory,
  formatInstallInventory,
  runUninstall,
} from "../src/commands/manage-install.js";
import {
  filterSelectOptions,
  sortDiscoveredModels,
  type TtySelectOptions,
} from "../src/channels/cli/tty-select.js";

const repoRoot = new URL("../../..", import.meta.url).pathname;

async function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["apps/di/dist/main.js", ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (exitCode) => resolvePromise({ exitCode, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.end();
  });
}

function createScriptedPrompter(steps: {
  asks: string[];
  selects?: string[];
  confirms: boolean[];
  secrets: string[];
}): { prompter: SetupPrompter; logs: string[] } {
  const asks = [...steps.asks];
  const selects = [...(steps.selects ?? [])];
  const confirms = [...steps.confirms];
  const secrets = [...steps.secrets];
  const logs: string[] = [];

  return {
    logs,
    prompter: {
      async ask(question: string, defaultValue?: string): Promise<string> {
        if (asks.length === 0) throw new Error(`Unexpected ask: ${question}`);
        const next = asks.shift()!;
        return next === "" && defaultValue !== undefined ? defaultValue : next;
      },
      async select(options: TtySelectOptions): Promise<string> {
        if (selects.length === 0) throw new Error(`Unexpected select: ${options.title}`);
        const next = selects.shift()!;
        return next === "" && options.defaultValue !== undefined ? options.defaultValue : next;
      },
      async confirm(question: string, defaultYes = true): Promise<boolean> {
        if (confirms.length === 0) throw new Error(`Unexpected confirm: ${question}`);
        const next = confirms.shift();
        return next === undefined ? defaultYes : next;
      },
      async secret(header: string): Promise<string> {
        if (secrets.length === 0) throw new Error(`Unexpected secret: ${header}`);
        return secrets.shift()!;
      },
      log(line = ""): void {
        logs.push(line);
      },
    },
  };
}

test("cli-defaults resolves dataDir priority and persists default across CLI commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-cli-defaults-"));
  const configDir = join(root, "xdg-di");
  const savedDataDir = join(root, "saved-data");
  const envDataDir = join(root, "env-data");
  const flagDataDir = join(root, "flag-data");
  const isolatedEnv: NodeJS.ProcessEnv = {
    DI_CONFIG_DIR: configDir,
    DI_NO_SYSTEM_CLI_CONFIG: "1",
    PI_SERVICE_DATA_DIR: undefined,
  };
  try {
    assert.equal(readSavedDefaultDataDir(isolatedEnv), undefined);
    assert.equal(resolveEffectiveDataDir(undefined, isolatedEnv), resolve("./data"));

    await saveDefaultDataDir(savedDataDir, { env: isolatedEnv });
    assert.equal(readSavedDefaultDataDir(isolatedEnv), resolve(savedDataDir));
    // Priority: explicit --data-dir > PI_SERVICE_DATA_DIR > saved default > ./data
    assert.equal(resolveEffectiveDataDir(undefined, isolatedEnv), resolve(savedDataDir));
    assert.equal(
      resolveEffectiveDataDir(undefined, { ...isolatedEnv, PI_SERVICE_DATA_DIR: envDataDir }),
      resolve(envDataDir),
    );
    assert.equal(
      resolveEffectiveDataDir(flagDataDir, { ...isolatedEnv, PI_SERVICE_DATA_DIR: envDataDir }),
      resolve(flagDataDir),
    );

    // End-to-end CLI: init --save-default lets subsequent commands omit --data-dir
    const cliDataDir = join(root, "cli-data");
    const cliEnv = {
      DI_CONFIG_DIR: join(root, "cli-cfg"),
      DI_NO_SYSTEM_CLI_CONFIG: "1",
      PI_SERVICE_DATA_DIR: undefined,
    };
    const init = await runCli(["init", "--data-dir", cliDataDir, "--save-default", "--no-feishu"], cliEnv);
    assert.equal(init.exitCode, 0, init.stderr);
    assert.match(init.stdout, /已记住默认目录/);

    const infoOut = await runCli(["info"], cliEnv);
    assert.equal(infoOut.exitCode, 0, infoOut.stderr);
    assert.match(infoOut.stdout, new RegExp(cliDataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const printService = await runCli(["service", "install", "--print"], cliEnv);
    assert.equal(printService.exitCode, 0, printService.stderr);
    assert.match(printService.stdout, new RegExp(cliDataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("service-manager detects Linux system systemd by default and renders valid systemd/launchd definitions", async () => {
  // Exec detection: Bun compiled binary vs Node script vs explicit path
  assert.deepEqual(
    resolveDaemonExecArgs(undefined, { execPath: "/usr/local/bin/di", argv: ["/usr/local/bin/di", "/$bunfs/root/main.js"] }),
    [resolve("/usr/local/bin/di")],
  );
  assert.deepEqual(
    resolveDaemonExecArgs(undefined, { execPath: "/usr/bin/node", argv: ["/usr/bin/node", "/opt/di/main.js"] }),
    [resolve("/usr/bin/node"), resolve("/opt/di/main.js")],
  );
  assert.deepEqual(resolveDaemonExecArgs("/custom/di"), [resolve("/custom/di")]);

  // Linux system-level systemd (default)
  const linuxSystem = await resolveServiceTarget({
    dataDir: "/var/lib/di",
    platform: "linux",
    runAsUser: "ubuntu",
    execPath: "/usr/local/bin/di",
    env: { HOME: "/home/ubuntu" },
  });
  assert.equal(linuxSystem.platform, "systemd");
  assert.equal(linuxSystem.scope, "system");
  assert.equal(linuxSystem.unitPath, "/etc/systemd/system/di.service");
  const systemUnit = renderSystemdUnit(linuxSystem);
  assert.match(systemUnit, /User=ubuntu/);
  assert.match(systemUnit, /EnvironmentFile=-\/var\/lib\/di\/config\/daemon\.env/);
  assert.match(systemUnit, /ExecStart=\/usr\/local\/bin\/di daemon --data-dir \/var\/lib\/di/);
  assert.match(systemUnit, /ExecReload=\/bin\/kill -HUP \$MAINPID/);
  assert.match(systemUnit, /NoNewPrivileges=true/);
  assert.match(systemUnit, /WantedBy=multi-user\.target/);

  // Paths with spaces, %, or UTF-8 must NOT be double-quoted in WorkingDirectory=/EnvironmentFile= (invalid systemd syntax)
  const specialPathTarget = await resolveServiceTarget({
    dataDir: "/var/lib/my di%1/研发",
    platform: "linux",
    runAsUser: "ubuntu",
    execPath: "/usr/local/bin/di",
    env: { HOME: "/home/ubuntu" },
  });
  const specialUnit = renderSystemdUnit(specialPathTarget);
  assert.match(specialUnit, /^WorkingDirectory=\/var\/lib\/my di%%1\/研发$/m);
  assert.match(specialUnit, /^EnvironmentFile=-\/var\/lib\/my di%%1\/研发\/config\/daemon\.env$/m);
  assert.doesNotMatch(specialUnit, /^WorkingDirectory="/m);
  assert.doesNotMatch(specialUnit, /^EnvironmentFile=-"/m);

  // Linux user-level systemd (explicit --user)
  const linuxUser = await resolveServiceTarget({
    dataDir: "/home/ubuntu/.local/share/di",
    platform: "linux",
    scope: "user",
    execPath: "/home/ubuntu/.local/bin/di",
    env: { HOME: "/home/ubuntu" },
  });
  assert.equal(linuxUser.scope, "user");
  assert.equal(linuxUser.unitPath, "/home/ubuntu/.config/systemd/user/di.service");
  const userUnit = renderSystemdUnit(linuxUser);
  assert.doesNotMatch(userUnit, /^User=/m);
  assert.doesNotMatch(userUnit, /NoNewPrivileges=true/);
  assert.match(userUnit, /WantedBy=default\.target/);

  // Linux system-level systemd with os-user isolation runs Control Plane as root (workers drop privs via setpriv)
  const linuxOsUser = await resolveServiceTarget({
    dataDir: "/var/lib/di",
    platform: "linux",
    osUserIsolation: true,
    execPath: "/usr/local/bin/di",
    env: { HOME: "/home/ubuntu" },
  });
  assert.equal(linuxOsUser.runAsUser, "root");
  assert.equal(linuxOsUser.osUserIsolation, true);
  const osUserUnit = renderSystemdUnit(linuxOsUser);
  assert.match(osUserUnit, /User=root/);
  assert.doesNotMatch(osUserUnit, /NoNewPrivileges=true/);
  await assert.rejects(
    () => resolveServiceTarget({ dataDir: "/var/lib/di", platform: "linux", scope: "user", osUserIsolation: true }),
    /系统级 systemd/,
  );

  // macOS launchd plist with XML escaping
  const macTarget = await resolveServiceTarget({
    dataDir: "/Users/alice/DI & Data",
    platform: "darwin",
    execPath: "/usr/local/bin/di",
    env: { HOME: "/Users/alice" },
  });
  assert.equal(macTarget.platform, "launchd");
  assert.equal(macTarget.label, "local.di.daemon");
  assert.equal(macTarget.unitPath, "/Users/alice/Library/LaunchAgents/local.di.daemon.plist");
  const plist = renderLaunchdPlist(macTarget, { PATH: "/usr/local/bin:/usr/bin" });
  assert.match(plist, /<string>local\.di\.daemon<\/string>/);
  assert.match(plist, /DI &amp; Data/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
});

test("tty-select sorts chat models above tts/image models and filters by multi-term query", () => {
  const sorted = sortDiscoveredModels([
    { id: "gemini-3.8-flash-lite-tts" },
    { id: "gpt-image-2" },
    { id: "gpt-6-luna" },
    { id: "nano-banana-pro-preview" },
    { id: "claude-sonnet-4-5" },
    { id: "gemini-4-carbon" },
  ]);
  const ids = sorted.map((m) => m.id);
  // All 3 chat models must appear before all 3 non-chat (tts/image/banana) models
  assert.deepEqual(ids.slice(0, 3), ["claude-sonnet-4-5", "gemini-4-carbon", "gpt-6-luna"]);
  assert.deepEqual(ids.slice(3), ["gemini-3.8-flash-lite-tts", "gpt-image-2", "nano-banana-pro-preview"]);

  const opts = sorted.map((m) => ({ value: m.id, label: m.id }));
  assert.deepEqual(
    filterSelectOptions(opts, "gpt luna").map((o) => o.value),
    ["gpt-6-luna"],
  );
  assert.deepEqual(
    filterSelectOptions(opts, "GEMINI 4").map((o) => o.value),
    ["gemini-4-carbon"],
  );
});

test("di setup wizard configures custom provider, avoids orphan default bot, verifies liveness and supports rerun", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-setup-wizard-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "cli-cfg");
  const isolatedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DI_CONFIG_DIR: configDir,
    DI_NO_SYSTEM_CLI_CONFIG: "1",
    PI_SERVICE_DATA_DIR: undefined,
    FEISHU_ABC_APP_ID: undefined,
    FEISHU_ABC_APP_SECRET: undefined,
    FEISHU_BOT2_APP_ID: undefined,
    FEISHU_BOT2_APP_SECRET: undefined,
  };

  assert.equal(isLikelyPrivateBaseUrl("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLikelyPrivateBaseUrl("http://192.168.1.20:8000/v1"), true);
  assert.equal(isLikelyPrivateBaseUrl("https://api.openai.com/v1"), false);

  let probeAttempts = 0;
  let installedServiceDataDir: string | undefined;

  const { prompter } = createScriptedPrompter({
    asks: [
      dataDir, // Step 1: data dir
      "corp-gw", // provider id
      "http://127.0.0.1:9/v1", // baseUrl (discovery fails fast -> manual model input)
      "gpt-5.4,claude-sonnet-4-5", // manual models
      "abc", // Step 3: custom bot name (must NOT leave an orphan "default" instance!)
      "cli_bad", // 1st attempt App ID (fails probe)
      "cli_good", // 2nd attempt App ID (passes probe)
    ],
    selects: [
      "custom", // Step 2: custom provider
      "openai-completions", // protocol
      "feishu", // Step 3: domain
      "mention", // groupMode
      "retry", // retry credentials after failed probe
    ],
    confirms: [
      true, // reasoning
      true, // vision
      true, // setup feishu
      true, // enable built-in personal-assistant template
      true, // run live smoke chat
      true, // install background service
    ],
    secrets: [
      "sk-wizard-secret", // provider API key
      "sec_bad", // 1st attempt Feishu secret
      "sec_good", // 2nd attempt Feishu secret
    ],
  });

  const savedAppId = process.env.FEISHU_ABC_APP_ID;
  const savedAppSecret = process.env.FEISHU_ABC_APP_SECRET;
  const savedDataDirEnv = process.env.PI_SERVICE_DATA_DIR;
  delete process.env.FEISHU_ABC_APP_ID;
  delete process.env.FEISHU_ABC_APP_SECRET;
  delete process.env.PI_SERVICE_DATA_DIR;

  try {
    const result = await runSetupWizard(
      prompter,
      { env: isolatedEnv, isolationMode: "none" },
      {
        probeFeishu: async ({ appId, domain }) => {
          probeAttempts += 1;
          if (appId === "cli_bad") {
            return { ok: false, domain: domain ?? "feishu", elapsedMs: 5, error: "invalid app_secret" };
          }
          return { ok: true, domain: domain ?? "feishu", elapsedMs: 12, botName: "DI Bot" };
        },
        smokeChatFn: async () => ({ ok: true, reply: "连接成功" }),
        resolveTargetFn: async (opts) => resolveServiceTarget({ ...opts, platform: "linux", execPath: "/usr/local/bin/di" }),
        installServiceFn: async (target) => {
          installedServiceDataDir = target.dataDir;
          return { target, started: true, unitContent: "" };
        },
        verifyServiceActiveFn: async () => ({ active: true, output: "active (running)" }),
      },
    );

    assert.equal(result.dataDir, resolve(dataDir));
    assert.equal(result.modelConfigured, true);
    assert.equal(result.defaultModel, "corp-gw/gpt-5.4");
    assert.equal(result.feishuConfigured, true);
    assert.equal(result.serviceInstalled, true);
    assert.equal(result.serviceActive, true);
    assert.equal(result.doctorOk, true);
    assert.equal(probeAttempts, 3); // 2 attempts in Step 3 retry + 1 probe in Step 4 doctor
    assert.equal(installedServiceDataDir, resolve(dataDir));
    assert.equal(readSavedDefaultDataDir(isolatedEnv), resolve(dataDir));

    // Must NOT contain an unconfigured orphan "default" Feishu instance
    const svcConfig = await loadServiceConfig({ dataDir }, isolatedEnv);
    assert.deepEqual(Object.keys(svcConfig.channels.feishu.instances), ["abc"]);
    assert.equal(svcConfig.channels.feishu.instances.abc?.templateDir, "templates/personal-assistant");
    assert.match(await readFile(join(dataDir, "config/templates/personal-assistant/SOUL.md"), "utf8"), /Soul/);
    assert.match(await readFile(join(dataDir, "config/templates/personal-assistant/extensions/soul-memory.js"), "utf8"), /before_agent_start/);

    // Verify 0600 permissions on auth.json and daemon.env
    if (process.platform !== "win32") {
      assert.equal((await stat(join(dataDir, "config/auth.json"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(dataDir, "config/daemon.env"))).mode & 0o777, 0o600);
    }
    const envRaw = await readFile(join(dataDir, "config/daemon.env"), "utf8");
    assert.match(envRaw, /FEISHU_ABC_APP_ID=cli_good/);
    assert.match(envRaw, /FEISHU_ABC_APP_SECRET=sec_good/);

    // Re-running setup on existing dataDir keeps existing model & Feishu when accepting defaults
    const rerun = createScriptedPrompter({
      asks: [
        "", // accept saved dataDir
      ],
      selects: [
        "", // default choice "skip": keep existing models
        "", // default choice "keep": keep existing feishu config
      ],
      confirms: [
        false, // skip live smoke chat
        true, // install service and test failed liveness reporting
      ],
      secrets: [],
    });
    const rerunResult = await runSetupWizard(
      rerun.prompter,
      { env: isolatedEnv, isolationMode: "none" },
      {
        probeFeishu: async ({ domain }) => ({ ok: true, domain: domain ?? "feishu", elapsedMs: 8, botName: "DI Bot" }),
        resolveTargetFn: async (opts) => resolveServiceTarget({ ...opts, platform: "linux", execPath: "/usr/local/bin/di" }),
        installServiceFn: async (target) => ({ target, started: true, unitContent: "" }),
        verifyServiceActiveFn: async () => ({ active: false, output: "failed (exit-code)" }),
      },
    );
    assert.equal(rerunResult.modelConfigured, true);
    assert.equal(rerunResult.defaultModel, "corp-gw/gpt-5.4");
    assert.equal(rerunResult.feishuConfigured, true);
    assert.equal(rerunResult.serviceInstalled, true);
    assert.equal(rerunResult.serviceActive, false);
    assert.ok(rerun.logs.some((line) => line.includes("未保持运行状态")));

    // Re-running setup and adding a new instance name with the SAME App ID disables the old instance cleanly
    const replaceRun = createScriptedPrompter({
      asks: [
        "", // accept saved dataDir
        "bot2", // new instance name
        "cli_good", // SAME App ID as abc
      ],
      selects: [
        "skip", // keep existing model
        "add", // add new Feishu instance
        "feishu", // domain
        "mention", // groupMode
        "replace", // disable conflicting old instance abc and enable bot2
      ],
      confirms: [
        false, // decline personal-assistant template for bot2
        false, // skip smoke chat
      ],
      secrets: [
        "sec_good", // Feishu secret
      ],
    });
    const replaceResult = await runSetupWizard(
      replaceRun.prompter,
      { env: isolatedEnv, isolationMode: "none", skipService: true },
      {
        probeFeishu: async ({ domain }) => ({ ok: true, domain: domain ?? "feishu", elapsedMs: 9, botName: "DI Bot" }),
      },
    );
    assert.equal(replaceResult.doctorOk, true);
    const afterReplace = await loadServiceConfig({ dataDir }, isolatedEnv);
    assert.equal(afterReplace.channels.feishu.instances.abc?.enabled, false);
    assert.equal(afterReplace.channels.feishu.instances.bot2?.enabled, true);
    assert.equal(afterReplace.channels.feishu.instances.bot2?.templateDir, undefined);

    // Verify isolation section persists across Feishu instance mutations and Linux wizard selects os-user
    const isoDir = join(root, "iso-data");
    await mutateIsolationConfig({ dataDir: isoDir }, { mode: "os-user", userPrefix: "di_", homeBaseDir: "/home" });
    await mutateFeishuInstanceConfig({ dataDir: isoDir }, "default", () => ({ enabled: true, groupMode: "mention" }));
    const loadedIso = await loadServiceConfig({ dataDir: isoDir });
    assert.equal(loadedIso.isolation.mode, "os-user");
    assert.equal(loadedIso.isolation.userPrefix, "di_");
    assert.equal(loadedIso.channels.feishu.instances.default?.enabled, true);

    const linuxIsoPrompter = createScriptedPrompter({
      asks: [
        join(root, "linux-iso"), // dataDir
      ],
      selects: [
        "os-user", // choose os-user isolation on Linux
        "skip", // skip model
      ],
      confirms: [
        false, // skip feishu
      ],
      secrets: [],
    });
    const linuxIsoResult = await runSetupWizard(
      linuxIsoPrompter.prompter,
      { env: isolatedEnv, platform: "linux", skipService: true },
    );
    assert.equal(linuxIsoResult.isolationMode, "os-user");
    assert.equal((await loadServiceConfig({ dataDir: linuxIsoResult.dataDir })).isolation.mode, "os-user");

    // Switching existing os-user config back to none via interactive wizard must persist isolation.mode = "none"
    assert.equal(isLikelyPrivateBaseUrl("http://[::1]:11434/v1"), true);
    const switchBackPrompter = createScriptedPrompter({
      asks: [linuxIsoResult.dataDir],
      selects: [
        "none", // switch back from os-user to none
        "skip", // skip model
      ],
      confirms: [false],
      secrets: [],
    });
    const switchBackResult = await runSetupWizard(
      switchBackPrompter.prompter,
      { env: isolatedEnv, platform: "linux", skipService: true },
    );
    assert.equal(switchBackResult.isolationMode, "none");
    assert.equal((await loadServiceConfig({ dataDir: linuxIsoResult.dataDir })).isolation.mode, "none");
  } finally {
    if (savedAppId === undefined) delete process.env.FEISHU_ABC_APP_ID;
    else process.env.FEISHU_ABC_APP_ID = savedAppId;
    if (savedAppSecret === undefined) delete process.env.FEISHU_ABC_APP_SECRET;
    else process.env.FEISHU_ABC_APP_SECRET = savedAppSecret;
    delete process.env.FEISHU_BOT2_APP_ID;
    delete process.env.FEISHU_BOT2_APP_SECRET;
    if (savedDataDirEnv === undefined) delete process.env.PI_SERVICE_DATA_DIR;
    else process.env.PI_SERVICE_DATA_DIR = savedDataDirEnv;
    await rm(root, { recursive: true, force: true });
  }
});

test("di info inventories written files and di uninstall safely handles dry-run, conservative mode and --purge-data", async () => {
  const root = await mkdtemp(join(tmpdir(), "di-info-uninstall-"));
  const homeDir = join(root, "home");
  const configDir = join(root, "xdg-di");
  const dataDir = join(root, "data");
  const fakeBin = join(root, "bin", "di");
  const fakeUserHome = join(root, "os-homes", "di_abc123");
  const fakeUnitDir = join(homeDir, ".config", "systemd", "user");
  const fakeUnitPath = join(fakeUnitDir, "di.service");

  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    DI_CONFIG_DIR: configDir,
    DI_NO_SYSTEM_CLI_CONFIG: "1",
    PI_SERVICE_DATA_DIR: undefined,
  };

  try {
    await mkdir(join(root, "bin"), { recursive: true });
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await mkdir(fakeUnitDir, { recursive: true });
    await writeFile(fakeUnitPath, "[Unit]\nDescription=DI\n");
    await mkdir(join(dataDir, "config"), { recursive: true });
    await mkdir(fakeUserHome, { recursive: true });
    await writeFile(join(dataDir, "config", "service.json"), JSON.stringify({ isolation: { mode: "os-user", group: "di-users" } }));
    await writeFile(join(dataDir, "config", "daemon.env"), "FEISHU_DEFAULT_APP_ID=cli_1\n", { mode: 0o600 });
    await writeFile(
      join(dataDir, "users.json"),
      JSON.stringify({
        users: [
          {
            userId: "u_abc123",
            displayName: "Alice",
            isAdmin: false,
            status: "active",
            createdAt: Date.now(),
            osUser: { username: "di_abc123", uid: 1001, gid: 988, homeDir: fakeUserHome, managed: true },
          },
          {
            userId: "u_ext999",
            displayName: "Ops",
            isAdmin: false,
            status: "active",
            createdAt: Date.now(),
            osUser: { username: "ops", uid: 1002, gid: 1002, homeDir: "/home/ops", managed: false },
          },
        ],
        identities: [],
      }),
    );
    await saveDefaultDataDir(dataDir, { env });

    const standaloneProc = { execPath: fakeBin, argv: [fakeBin, "/$bunfs/root/main.js"] };
    const inv = await collectInstallInventory({ platform: "linux", env, proc: standaloneProc });
    assert.equal(inv.dataDir, resolve(dataDir));
    assert.equal(inv.isolationMode, "os-user");
    assert.equal(inv.binary.standalone, true);
    assert.equal(inv.binary.exists, true);
    assert.equal(inv.cliConfigs.some((c) => c.exists && c.savedDataDir === resolve(dataDir)), true);
    assert.equal(inv.services.some((s) => s.scope === "user" && s.exists), true);
    assert.equal(inv.dataFiles.find((f) => f.path.endsWith("daemon.env"))?.exists, true);
    assert.equal(inv.osUsers.length, 2);

    const formatted = formatInstallInventory(inv);
    assert.match(formatted, /di_abc123.*DI 自动创建/);
    assert.match(formatted, /ops.*外部 bind-os/);

    // 1. --dry-run modifies nothing
    const dryLogs: string[] = [];
    const dry = await runUninstall(
      { platform: "linux", env, proc: standaloneProc, dryRun: true },
      { log: (l) => dryLogs.push(l) },
    );
    assert.equal(dry.dryRun, true);
    assert.ok(await stat(fakeBin));
    assert.ok(await stat(join(configDir, "cli.json")));
    assert.ok(await stat(dataDir));

    // 2. Conservative uninstall removes service, cli.json and standalone binary, preserves dataDir and OS users
    const uninstalledTargets: string[] = [];
    const conservativeLogs: string[] = [];
    const res1 = await runUninstall(
      { platform: "linux", env, proc: standaloneProc, yes: true },
      {
        uninstallServiceFn: async (target) => {
          uninstalledTargets.push(target.unitPath);
          await rm(target.unitPath, { force: true });
          return "ok";
        },
        log: (l) => conservativeLogs.push(l),
      },
    );
    assert.equal(res1.cancelled, false);
    assert.deepEqual(uninstalledTargets, [fakeUnitPath]);
    assert.equal(res1.removedBinary, true);
    assert.equal(res1.removedDataDir, false);
    assert.equal(res1.removedFiles.length, 1);
    assert.ok(await stat(dataDir));
    assert.ok(await stat(fakeUserHome));
    assert.ok(conservativeLogs.some((l) => l.includes("sudo userdel -r di_abc123")));
    assert.ok(!conservativeLogs.some((l) => l.includes("userdel -r ops")));
    await assert.rejects(() => stat(fakeBin));

    // 3. --purge-data removes dataDir; dev/Node process must NEVER remove node binary
    const devProc = { execPath: process.execPath, argv: [process.execPath, "apps/di/dist/main.js"] };
    const res2 = await runUninstall(
      { dataDir, platform: "linux", env, proc: devProc, purgeData: true, yes: true },
      { log: () => undefined },
    );
    assert.equal(res2.removedBinary, false);
    assert.equal(res2.removedDataDir, true);
    await assert.rejects(() => stat(dataDir));
    assert.ok(await stat(process.execPath));

    // 4. End-to-end CLI `di info --json` succeeds
    const cliInfo = await runCli(["info", "--json", "--data-dir", dataDir], {
      DI_CONFIG_DIR: configDir,
      DI_NO_SYSTEM_CLI_CONFIG: "1",
      PI_SERVICE_DATA_DIR: undefined,
    });
    assert.equal(cliInfo.exitCode, 0, cliInfo.stderr);
    const parsedInfo = JSON.parse(cliInfo.stdout) as { dataDir: string; binary: { standalone: boolean } };
    assert.equal(parsedInfo.dataDir, resolve(dataDir));
    assert.equal(parsedInfo.binary.standalone, false);

    // 5. --purge-data refuses dangerous paths (/, HOME, or non-DI non-empty directories)
    const nonDiDir = join(root, "unrelated-user-files");
    await mkdir(nonDiDir, { recursive: true });
    await writeFile(join(nonDiDir, "important.txt"), "do-not-delete", "utf8");
    await assert.rejects(
      () => runUninstall({ dataDir: "/", platform: "linux", env, proc: devProc, purgeData: true, yes: true }, { log: () => undefined }),
      /安全拒绝/,
    );
    await assert.rejects(
      () => runUninstall({ dataDir: homeDir, platform: "linux", env, proc: devProc, purgeData: true, yes: true }, { log: () => undefined }),
      /安全拒绝/,
    );
    await assert.rejects(
      () => runUninstall({ dataDir: nonDiDir, platform: "linux", env, proc: devProc, purgeData: true, yes: true }, { log: () => undefined }),
      /不包含任何 DI 特征文件/,
    );
    assert.equal(await readFile(join(nonDiDir, "important.txt"), "utf8"), "do-not-delete");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
