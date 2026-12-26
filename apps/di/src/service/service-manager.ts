import { spawn, spawnSync } from "node:child_process";
import { access, chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type ServicePlatform = "systemd" | "launchd";
export type ServiceScope = "system" | "user";

export interface ServiceTarget {
  platform: ServicePlatform;
  scope: ServiceScope;
  serviceName: string;
  label: string;
  unitPath: string;
  dataDir: string;
  stdoutLogPath?: string;
  stderrLogPath?: string;
  runAsUser?: string;
  /** true 表示 service.json 启用了 Linux os-user 隔离模式（控制面需以 root 调度降权 Worker）。 */
  osUserIsolation?: boolean;
  execArgs: string[];
}

export interface ResolveServiceTargetOptions {
  dataDir: string;
  serviceName?: string;
  scope?: ServiceScope;
  runAsUser?: string;
  osUserIsolation?: boolean;
  execPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const SERVICE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const POSIX_USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function validateServiceName(name: string): string {
  const trimmed = name.trim();
  if (!SERVICE_NAME_PATTERN.test(trimmed)) {
    throw new Error(`服务名称无效: ${name}（须为 1–32 个小写字母、数字、下划线或连字符，且以小写字母开头）`);
  }
  return trimmed;
}

/** 识别当前运行的 di 可执行方式（Bun 单文件二进制 vs node/tsx 脚本）。 */
export function resolveDaemonExecArgs(
  explicitExec?: string,
  proc: { execPath: string; argv: string[] } = process,
): string[] {
  if (explicitExec?.trim()) return [resolve(explicitExec.trim())];
  const execBase = basename(proc.execPath).replace(/\.exe$/i, "").toLowerCase();
  const entry = proc.argv[1];
  const isBunVirtual = Boolean(entry && (entry.startsWith("/$bunfs/") || entry.startsWith("B:/~BUN/") || entry.startsWith("B:\\~BUN\\")));
  if (isBunVirtual || !entry || !["node", "nodejs", "bun", "tsx"].includes(execBase)) {
    return [resolve(proc.execPath)];
  }
  return [resolve(proc.execPath), resolve(entry)];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeSystemdSpecifiers(value: string): string {
  return value.replace(/%/g, "%%");
}

function quoteSystemdArg(arg: string): string {
  const escaped = escapeSystemdSpecifiers(arg);
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(escaped)) return escaped;
  return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatSystemdPathValue(pathValue: string, prefix = ""): string {
  if (/[\r\n]/.test(pathValue)) {
    throw new Error(`systemd 路径不能包含换行符: ${pathValue}`);
  }
  // systemd 的 WorkingDirectory= 与 EnvironmentFile= 均不剥离外层双引号，直接原样传绝对路径并转义 % -> %%
  return `${prefix}${escapeSystemdSpecifiers(pathValue)}`;
}

function defaultRunAsUser(env: NodeJS.ProcessEnv): string | undefined {
  const sudoUser = env.SUDO_USER?.trim();
  if (sudoUser && sudoUser !== "root") return sudoUser;
  try {
    return userInfo().username;
  } catch {
    return env.USER?.trim() || undefined;
  }
}

function resolveUserHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

export function systemUnitPath(serviceName: string): string {
  return `/etc/systemd/system/${serviceName}.service`;
}

export function userUnitPath(serviceName: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? resolve(xdg) : join(resolveUserHome(env), ".config");
  return join(base, "systemd", "user", `${serviceName}.service`);
}

export function launchdLabel(serviceName: string): string {
  return `local.${serviceName}.daemon`;
}

export function launchdPlistPath(serviceName: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveUserHome(env), "Library", "LaunchAgents", `${launchdLabel(serviceName)}.plist`);
}

/** 自动探测目标平台与已安装 scope（Linux 默认 system，以便直接用 systemctl status di）。 */
export async function detectServiceScope(
  serviceName: string,
  explicitScope?: ServiceScope,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ servicePlatform: ServicePlatform; scope: ServiceScope }> {
  if (platform === "darwin") {
    if (explicitScope === "system") {
      throw new Error("macOS 当前通过当前用户的 LaunchAgents（launchd）托管服务，请省略 --system。");
    }
    return { servicePlatform: "launchd", scope: "user" };
  }
  if (platform !== "linux") {
    throw new Error(`当前操作系统 (${platform}) 暂不支持 di service 托管，请直接使用 di daemon 运行。`);
  }
  if (explicitScope) return { servicePlatform: "systemd", scope: explicitScope };
  if (await pathExists(systemUnitPath(serviceName))) {
    return { servicePlatform: "systemd", scope: "system" };
  }
  if (await pathExists(userUnitPath(serviceName, env))) {
    return { servicePlatform: "systemd", scope: "user" };
  }
  return { servicePlatform: "systemd", scope: "system" };
}

export async function resolveServiceTarget(options: ResolveServiceTargetOptions): Promise<ServiceTarget> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const serviceName = validateServiceName(options.serviceName ?? "di");
  const dataDir = resolve(options.dataDir);
  const { servicePlatform, scope } = await detectServiceScope(serviceName, options.scope, platform, env);
  const execArgs = resolveDaemonExecArgs(options.execPath);

  if (servicePlatform === "launchd") {
    const label = launchdLabel(serviceName);
    const logsDir = join(dataDir, "logs");
    return {
      platform: "launchd",
      scope: "user",
      serviceName,
      label,
      unitPath: launchdPlistPath(serviceName, env),
      dataDir,
      stdoutLogPath: join(logsDir, "daemon.stdout.log"),
      stderrLogPath: join(logsDir, "daemon.stderr.log"),
      execArgs,
    };
  }

  if (options.osUserIsolation && scope === "user") {
    throw new Error("isolation.mode = \"os-user\" 需要 Linux 系统级 systemd 控制面（请勿传 --user）。");
  }
  const explicitRunAs = options.runAsUser?.trim();
  if (explicitRunAs) {
    if (!POSIX_USERNAME_PATTERN.test(explicitRunAs)) {
      throw new Error(`无效的 --run-as 用户名: ${explicitRunAs}`);
    }
    if (options.osUserIsolation && explicitRunAs !== "root") {
      throw new Error("isolation.mode = \"os-user\" 要求控制面以 root 运行（以便 setpriv 降权拉起每用户 Worker），不能通过 --run-as 指定非 root 用户。");
    }
  }
  const runAsUser =
    scope === "system"
      ? (explicitRunAs || (options.osUserIsolation ? "root" : defaultRunAsUser(env)))
      : undefined;
  return {
    platform: "systemd",
    scope,
    serviceName,
    label: `${serviceName}.service`,
    unitPath: scope === "system" ? systemUnitPath(serviceName) : userUnitPath(serviceName, env),
    dataDir,
    runAsUser,
    ...(options.osUserIsolation ? { osUserIsolation: true } : {}),
    execArgs,
  };
}

/** 生成 Linux systemd service unit 内容。 */
export function renderSystemdUnit(target: ServiceTarget): string {
  const daemonArgs = [...target.execArgs, "daemon", "--data-dir", target.dataDir];
  const envFile = join(target.dataDir, "config", "daemon.env");
  const lines = [
    "[Unit]",
    `Description=DI Multi-User AI Assistant Daemon (${target.serviceName})`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(target.scope === "system" && target.runAsUser ? [`User=${target.runAsUser}`] : []),
    `WorkingDirectory=${formatSystemdPathValue(target.dataDir)}`,
    `Environment=${quoteSystemdArg(`PI_SERVICE_DATA_DIR=${target.dataDir}`)}`,
    `EnvironmentFile=${formatSystemdPathValue(envFile, "-")}`,
    `ExecStart=${daemonArgs.map(quoteSystemdArg).join(" ")}`,
    "ExecReload=/bin/kill -HUP $MAINPID",
    "Restart=on-failure",
    "RestartSec=5",
    // 普通模式开启 NoNewPrivileges；os-user 模式下由各用户 Worker 自身通过 setpriv --no-new-privs 强制启用
    ...(target.scope === "system" && !target.osUserIsolation ? ["NoNewPrivileges=true"] : []),
    "",
    "[Install]",
    `WantedBy=${target.scope === "system" ? "multi-user.target" : "default.target"}`,
    "",
  ];
  return lines.join("\n");
}

/** 生成 macOS launchd LaunchAgent plist 内容。 */
export function renderLaunchdPlist(target: ServiceTarget, env: NodeJS.ProcessEnv = process.env): string {
  const daemonArgs = [...target.execArgs, "daemon", "--data-dir", target.dataDir];
  const stdoutLog = target.stdoutLogPath ?? join(target.dataDir, "logs", "daemon.stdout.log");
  const stderrLog = target.stderrLogPath ?? join(target.dataDir, "logs", "daemon.stderr.log");
  const pathEnv = env.PATH?.trim() || "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(target.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...daemonArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(target.dataDir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PI_SERVICE_DATA_DIR</key>",
    `    <string>${escapeXml(target.dataDir)}</string>`,
    "    <key>PATH</key>",
    `    <string>${escapeXml(pathEnv)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(stdoutLog)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(stderrLog)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderServiceDefinition(target: ServiceTarget, env: NodeJS.ProcessEnv = process.env): string {
  return target.platform === "launchd" ? renderLaunchdPlist(target, env) : renderSystemdUnit(target);
}

/** 尽力收紧敏感配置文件权限为 0600。 */
export async function hardenDataDirPermissions(dataDir: string): Promise<void> {
  if (process.platform === "win32") return;
  for (const rel of ["config/daemon.env", "config/auth.json", "users.json"]) {
    try {
      await chmod(join(dataDir, rel), 0o600);
    } catch {
      // 文件尚未存在或无权限修改时跳过
    }
  }
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function runCommandSync(
  command: string,
  args: string[],
  options: { input?: string; inheritStdio?: boolean; allowNonZero?: boolean } = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    input: options.input,
    stdio: options.inheritStdio ? "inherit" : "pipe",
  });
  if (result.error) {
    throw new Error(`执行 ${command} 失败: ${result.error.message}`);
  }
  const status = result.status ?? 1;
  if (!options.allowNonZero && status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`命令 ${command} ${args.join(" ")} 执行失败 (退出码 ${status})${detail ? `:\n${detail}` : ""}`);
  }
  return {
    status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runSystemctl(
  scope: ServiceScope,
  args: string[],
  options: { privileged?: boolean; inheritStdio?: boolean; allowNonZero?: boolean } = {},
): { status: number; stdout: string; stderr: string } {
  const fullArgs = scope === "user" ? ["--user", ...args] : args;
  const needSudo = scope === "system" && options.privileged && !isRoot();
  if (needSudo) {
    return runCommandSync("sudo", ["systemctl", ...fullArgs], options);
  }
  return runCommandSync("systemctl", fullArgs, options);
}

function assertSystemdAvailable(): void {
  const check = spawnSync("systemctl", ["--version"], { encoding: "utf8" });
  if (check.error || check.status !== 0) {
    throw new Error("当前系统未检测到可用的 systemd (systemctl)。请直接使用 di daemon 前台或通过其他进程管理器运行。");
  }
}

async function writeSystemFilePrivileged(filePath: string, content: string): Promise<void> {
  if (isRoot()) {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content, { encoding: "utf8", mode: 0o644 });
    return;
  }
  runCommandSync("sudo", ["mkdir", "-p", dirname(filePath)]);
  runCommandSync("sudo", ["tee", filePath], { input: content });
  runCommandSync("sudo", ["chmod", "644", filePath]);
}

async function removeSystemFilePrivileged(filePath: string): Promise<void> {
  if (!(await pathExists(filePath))) return;
  if (isRoot()) {
    await rm(filePath, { force: true });
    return;
  }
  runCommandSync("sudo", ["rm", "-f", filePath]);
}

function launchdDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return `gui/${uid}`;
}

function parseLaunchdPid(output: string): number | undefined {
  const match = output.match(/^\s*pid\s*=\s*(\d+)/m);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export interface InstallServiceResult {
  target: ServiceTarget;
  started: boolean;
  unitContent: string;
}

async function waitForLaunchdUnload(serviceId: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const check = runCommandSync("launchctl", ["print", serviceId], { allowNonZero: true });
    if (check.status !== 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function ensureNoneModeDataDirOwnership(dataDir: string, runAsUser: string): Promise<void> {
  if (!POSIX_USERNAME_PATTERN.test(runAsUser)) return;
  let rootInfo;
  try {
    rootInfo = await lstat(dataDir);
  } catch {
    return;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return;

  let hasRootOwnedDiFiles = rootInfo.uid === 0;
  if (!hasRootOwnedDiFiles) {
    for (const rel of ["config", "config/service.json", "config/daemon.env", "config/auth.json", "config/models.json", "users.json"]) {
      try {
        const info = await lstat(join(dataDir, rel));
        if (!info.isSymbolicLink() && info.uid === 0) {
          hasRootOwnedDiFiles = true;
          break;
        }
      } catch {
        // ignore missing optional paths
      }
    }
  }
  if (hasRootOwnedDiFiles) {
    // 仅在不跟随符号链接的前提下将 root 创建的数据目录属主移交给运行账号（兼容 sudo di setup / sudo di init 后安装 none 服务）
    runCommandSync("chown", ["-h", "-R", `${runAsUser}:`, dataDir], { allowNonZero: true });
  }
}

export async function installService(
  target: ServiceTarget,
  options: { start?: boolean } = {},
): Promise<InstallServiceResult> {
  const start = options.start ?? true;
  await mkdir(target.dataDir, { recursive: true });
  await hardenDataDirPermissions(target.dataDir);
  if (
    target.platform === "systemd" &&
    target.scope === "system" &&
    !target.osUserIsolation &&
    target.runAsUser &&
    target.runAsUser !== "root" &&
    isRoot()
  ) {
    await ensureNoneModeDataDirOwnership(target.dataDir, target.runAsUser);
  }
  const unitContent = renderServiceDefinition(target);

  if (target.platform === "launchd") {
    if (target.stdoutLogPath) await mkdir(dirname(target.stdoutLogPath), { recursive: true });
    await mkdir(dirname(target.unitPath), { recursive: true });
    await writeFile(target.unitPath, unitContent, "utf8");
    const domain = launchdDomain();
    const serviceId = `${domain}/${target.label}`;
    // 卸载旧实例并等待 launchd 异步完成卸载，避免紧随其后的 bootstrap 竞争报错
    const prev = runCommandSync("launchctl", ["bootout", serviceId], { allowNonZero: true });
    if (prev.status === 0) {
      await waitForLaunchdUnload(serviceId);
    }
    if (start) {
      runCommandSync("launchctl", ["bootstrap", domain, target.unitPath]);
      // plist 已配置 RunAtLoad=true，仅在尚未拉起时补发 kickstart，避免双启动
      const printed = runCommandSync("launchctl", ["print", serviceId], { allowNonZero: true });
      if (printed.status !== 0 || !parseLaunchdPid(printed.stdout)) {
        runCommandSync("launchctl", ["kickstart", serviceId], { allowNonZero: true });
      }
    }
    return { target, started: start, unitContent };
  }

  assertSystemdAvailable();
  if (target.scope === "system") {
    try {
      const wasActive = start && runSystemctl("system", ["is-active", target.serviceName], { allowNonZero: true }).stdout.trim() === "active";
      await writeSystemFilePrivileged(target.unitPath, unitContent);
      runSystemctl("system", ["daemon-reload"], { privileged: true });
      runSystemctl("system", start ? ["enable", "--now", target.serviceName] : ["enable", target.serviceName], {
        privileged: true,
      });
      if (wasActive) {
        runSystemctl("system", ["restart", target.serviceName], { privileged: true });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${msg}\n提示：如果没有 sudo 权限，可改用用户级服务：di service install --user --data-dir ${target.dataDir}`,
      );
    }
  } else {
    const wasActive = start && runSystemctl("user", ["is-active", target.serviceName], { allowNonZero: true }).stdout.trim() === "active";
    await mkdir(dirname(target.unitPath), { recursive: true });
    await writeFile(target.unitPath, unitContent, "utf8");
    runSystemctl("user", ["daemon-reload"]);
    runSystemctl("user", start ? ["enable", "--now", target.serviceName] : ["enable", target.serviceName]);
    if (wasActive) {
      runSystemctl("user", ["restart", target.serviceName]);
    }
  }
  return { target, started: start, unitContent };
}

export async function controlService(
  target: ServiceTarget,
  action: "start" | "stop" | "restart" | "reload",
): Promise<string> {
  if (target.platform === "launchd") {
    const domain = launchdDomain();
    const serviceId = `${domain}/${target.label}`;
    if (action === "start") {
      if (!(await pathExists(target.unitPath))) {
        throw new Error(`服务尚未安装：${target.unitPath}。请先运行 di service install。`);
      }
      const loaded = runCommandSync("launchctl", ["print", serviceId], { allowNonZero: true });
      if (loaded.status !== 0) {
        runCommandSync("launchctl", ["bootstrap", domain, target.unitPath]);
      }
      runCommandSync("launchctl", ["kickstart", serviceId], { allowNonZero: true });
      return `已启动 macOS 服务：${target.label}`;
    }
    if (action === "stop") {
      runCommandSync("launchctl", ["bootout", serviceId], { allowNonZero: true });
      return `已停止 macOS 服务：${target.label}`;
    }
    if (action === "restart") {
      if (!(await pathExists(target.unitPath))) {
        throw new Error(`服务尚未安装：${target.unitPath}。请先运行 di service install。`);
      }
      const loaded = runCommandSync("launchctl", ["print", serviceId], { allowNonZero: true });
      if (loaded.status !== 0) {
        runCommandSync("launchctl", ["bootstrap", domain, target.unitPath]);
      }
      runCommandSync("launchctl", ["kickstart", "-k", serviceId]);
      return `已重启 macOS 服务：${target.label}`;
    }
    // reload -> SIGHUP
    const printed = runCommandSync("launchctl", ["print", serviceId], { allowNonZero: true });
    const pid = printed.status === 0 ? parseLaunchdPid(printed.stdout) : undefined;
    if (!pid) {
      throw new Error(`服务 ${target.label} 当前未在运行，无法热重载。`);
    }
    process.kill(pid, "SIGHUP");
    return `已热重载 macOS 服务：${target.label}（PID ${pid}，在线会话不断线）`;
  }

  assertSystemdAvailable();
  if (!(await pathExists(target.unitPath))) {
    throw new Error(`服务尚未安装：${target.unitPath}。请先运行 di service install。`);
  }
  runSystemctl(target.scope, [action, target.serviceName], { privileged: true });
  const labels: Record<typeof action, string> = {
    start: "已启动",
    stop: "已停止",
    restart: "已重启",
    reload: "已热重载",
  };
  const scopeLabel = target.scope === "system" ? "系统级" : "用户级";
  return action === "reload"
    ? `${labels[action]} systemd 服务：${target.serviceName}（${scopeLabel}，在线会话不断线）`
    : `${labels[action]} systemd 服务：${target.serviceName}（${scopeLabel}）`;
}

export async function uninstallService(target: ServiceTarget): Promise<string> {
  if (target.platform === "launchd") {
    const serviceId = `${launchdDomain()}/${target.label}`;
    runCommandSync("launchctl", ["bootout", serviceId], { allowNonZero: true });
    await rm(target.unitPath, { force: true });
    return `已卸载 macOS 服务 ${target.label}（已保留数据目录 ${target.dataDir}）。`;
  }

  assertSystemdAvailable();
  if (await pathExists(target.unitPath)) {
    runSystemctl(target.scope, ["disable", "--now", target.serviceName], { privileged: true, allowNonZero: true });
    if (target.scope === "system") {
      await removeSystemFilePrivileged(target.unitPath);
    } else {
      await rm(target.unitPath, { force: true });
    }
    runSystemctl(target.scope, ["daemon-reload"], { privileged: true, allowNonZero: true });
  }
  return `已卸载 systemd 服务 ${target.serviceName}（已保留数据目录 ${target.dataDir}）。`;
}

export async function showServiceStatus(target: ServiceTarget): Promise<{ active: boolean; output: string }> {
  const installed = await pathExists(target.unitPath);
  if (!installed) {
    return {
      active: false,
      output: [
        `服务未安装：${target.unitPath}`,
        `数据目录：${target.dataDir}`,
        "提示：运行 di service install 一键安装并启动后台服务。",
      ].join("\n"),
    };
  }

  if (target.platform === "launchd") {
    const serviceId = `${launchdDomain()}/${target.label}`;
    const result = runCommandSync("launchctl", ["print", serviceId], { allowNonZero: true });
    const pid = result.status === 0 ? parseLaunchdPid(result.stdout) : undefined;
    const stateMatch = result.stdout.match(/^\s*state\s*=\s*(.+)$/m);
    const active = result.status === 0 && (Boolean(pid) || stateMatch?.[1]?.trim() === "running");
    return {
      active,
      output: [
        `服务：${target.label}（macOS launchd）`,
        `状态：${active ? `运行中${pid ? ` (PID ${pid})` : ""}` : "未运行"}`,
        `配置：${target.unitPath}`,
        `数据目录：${target.dataDir}`,
        `日志：${target.stdoutLogPath ?? ""} / ${target.stderrLogPath ?? ""}`,
      ].join("\n"),
    };
  }

  assertSystemdAvailable();
  const isActive = runSystemctl(target.scope, ["is-active", target.serviceName], { allowNonZero: true });
  const detail = runSystemctl(target.scope, ["status", target.serviceName, "--no-pager"], { allowNonZero: true });
  const active = isActive.stdout.trim() === "active";
  return {
    active,
    output: detail.stdout.trim() || detail.stderr.trim() || `状态：${isActive.stdout.trim() || "unknown"}`,
  };
}

export async function streamServiceLogs(
  target: ServiceTarget,
  options: { follow?: boolean; lines?: number } = {},
): Promise<void> {
  const lines = Math.max(1, Math.min(options.lines ?? 100, 10_000));
  if (target.platform === "launchd") {
    const files = [target.stdoutLogPath, target.stderrLogPath].filter((p): p is string => Boolean(p));
    const existing: string[] = [];
    for (const file of files) {
      if (await pathExists(file)) existing.push(file);
    }
    if (existing.length === 0) {
      console.log(`尚未生成日志文件（预期路径：${files.join(" / ")}）。`);
      return;
    }
    if (options.follow) {
      await new Promise<void>((resolvePromise, reject) => {
        const child = spawn("tail", ["-n", String(lines), "-f", ...existing], { stdio: "inherit" });
        child.on("error", reject);
        child.on("close", () => resolvePromise());
      });
      return;
    }
    for (const file of existing) {
      const content = await readFile(file, "utf8");
      const tail = content.split(/\r?\n/).slice(-lines).join("\n").trim();
      if (existing.length > 1) console.log(`=== ${file} ===`);
      if (tail) console.log(tail);
    }
    return;
  }

  assertSystemdAvailable();
  const args = [
    ...(target.scope === "user" ? ["--user"] : []),
    "-u",
    target.serviceName,
    "-n",
    String(lines),
    "--no-pager",
    ...(options.follow ? ["-f"] : []),
  ];
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn("journalctl", args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code && code !== 0 && !options.follow) {
        reject(new Error(`journalctl 退出码 ${code}；若无权限读取系统日志可尝试 sudo journalctl -u ${target.serviceName}`));
        return;
      }
      resolvePromise();
    });
  });
}
