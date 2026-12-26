import { readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import {
  resolveEffectiveDataDir,
  resolveUserCliConfigPath,
  SYSTEM_CLI_CONFIG_PATH,
} from "../config/cli-defaults.js";
import { loadServiceConfig, type IsolationMode } from "../config/service-config.js";
import {
  launchdLabel,
  launchdPlistPath,
  resolveDaemonExecArgs,
  resolveServiceTarget,
  systemUnitPath,
  uninstallService,
  userUnitPath,
  type ServicePlatform,
  type ServiceScope,
  type ServiceTarget,
} from "../service/service-manager.js";
import { CLI_VERSION } from "../version.js";

export interface InventoryPathItem {
  label: string;
  path: string;
  kind: "file" | "dir";
  exists: boolean;
  mode?: string;
}

export interface InventoryServiceItem {
  platform: ServicePlatform;
  scope: ServiceScope;
  label: string;
  unitPath: string;
  exists: boolean;
}

export interface InventoryCliConfigItem {
  scope: "user" | "system";
  path: string;
  exists: boolean;
  savedDataDir?: string;
}

export interface InventoryOsUserItem {
  userId: string;
  username: string;
  uid: number;
  homeDir: string;
  managed: boolean;
  homeExists: boolean;
}

export interface InstallInventory {
  version: string;
  platform: NodeJS.Platform;
  dataDir: string;
  dataDirExists: boolean;
  permissionDenied?: boolean;
  isolationMode: IsolationMode;
  isolationGroup?: string;
  binary: {
    path: string;
    standalone: boolean;
    exists: boolean;
  };
  cliConfigs: InventoryCliConfigItem[];
  services: InventoryServiceItem[];
  dataFiles: InventoryPathItem[];
  cacheDir?: InventoryPathItem;
  osUsers: InventoryOsUserItem[];
}

export interface CollectInventoryOptions {
  dataDir?: string;
  serviceName?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  proc?: { execPath: string; argv: string[] };
}

async function inspectPath(path: string): Promise<{ exists: boolean; mode?: string }> {
  try {
    const info = await stat(path);
    const mode = process.platform === "win32" ? undefined : `0${(info.mode & 0o777).toString(8)}`;
    return { exists: true, ...(mode ? { mode } : {}) };
  } catch {
    return { exists: false };
  }
}

async function readSavedDir(path: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { dataDir?: unknown };
    return typeof parsed.dataDir === "string" && parsed.dataDir.trim() ? parsed.dataDir.trim() : undefined;
  } catch {
    return undefined;
  }
}

function isPermissionDeniedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:EACCES|EPERM)\b|permission denied/i.test(msg);
}

async function readOsUsers(dataDir: string): Promise<{ users: InventoryOsUserItem[]; permissionDenied: boolean }> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, "users.json"), "utf8")) as {
      users?: Array<{
        userId?: string;
        osUser?: { username?: string; uid?: number; homeDir?: string; managed?: boolean };
      }>;
    };
    const items: InventoryOsUserItem[] = [];
    for (const user of raw.users ?? []) {
      const os = user.osUser;
      if (!user.userId || !os?.username || !os.homeDir || typeof os.uid !== "number") continue;
      const homeInfo = await inspectPath(os.homeDir);
      items.push({
        userId: user.userId,
        username: os.username,
        uid: os.uid,
        homeDir: os.homeDir,
        managed: Boolean(os.managed),
        homeExists: homeInfo.exists,
      });
    }
    return { users: items, permissionDenied: false };
  } catch (error) {
    return { users: [], permissionDenied: isPermissionDeniedError(error) };
  }
}

/** 防止 `--purge-data` 误删根目录、家目录、系统目录或非 DI 数据目录。 */
async function assertSafePurgeDataDir(
  dataDir: string,
  inv: InstallInventory,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const target = resolve(dataDir);
  const forbidden = new Set<string>([
    "/",
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/lib64",
    "/opt",
    "/proc",
    "/root",
    "/run",
    "/sbin",
    "/srv",
    "/sys",
    "/tmp",
    "/usr",
    "/usr/local",
    "/var",
    "/var/lib",
    "/Users",
    "/Applications",
    "/System",
    "/Library",
    resolve(process.cwd()),
  ]);
  for (const candidate of [env.HOME, env.USERPROFILE, (() => { try { return homedir(); } catch { return undefined; } })()]) {
    if (candidate?.trim()) forbidden.add(resolve(candidate.trim()));
  }
  if (forbidden.has(target)) {
    throw new Error(`安全拒绝：不允许通过 --purge-data 递归删除受保护目录 (${target})。`);
  }
  const hasDiMarker = inv.dataFiles.some((item) => item.exists);
  if (!hasDiMarker) {
    let entries: string[] = [];
    try {
      entries = await readdir(target);
    } catch (error) {
      throw new Error(`无法检查数据目录 ${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (entries.length > 0) {
      throw new Error(
        `安全拒绝：目录 ${target} 非空且不包含任何 DI 特征文件（config/service.json、users.json、homes 等），拒绝递归删除。`,
      );
    }
  }
}

export async function collectInstallInventory(options: CollectInventoryOptions = {}): Promise<InstallInventory> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const serviceName = options.serviceName ?? "di";
  const proc = options.proc ?? process;

  const dataDir = resolveEffectiveDataDir(options.dataDir, env);
  const dataDirInfo = await inspectPath(dataDir);

  let isolationMode: IsolationMode = "none";
  let isolationGroup: string | undefined;
  let permissionDenied = false;
  try {
    const config = await loadServiceConfig({ dataDir }, env);
    isolationMode = config.isolation.mode;
    isolationGroup = config.isolation.group;
  } catch (error) {
    if (isPermissionDeniedError(error)) permissionDenied = true;
    // 尚未初始化或配置损坏时按默认值展示清单
  }

  const execArgs = resolveDaemonExecArgs(undefined, proc);
  const binaryPath = execArgs[0] ?? proc.execPath;
  const binaryStandalone = execArgs.length === 1;
  const binaryInfo = await inspectPath(binaryPath);

  const cliConfigs: InventoryCliConfigItem[] = [];
  const userCliPath = resolveUserCliConfigPath(env);
  if (userCliPath) {
    const info = await inspectPath(userCliPath);
    cliConfigs.push({
      scope: "user",
      path: userCliPath,
      exists: info.exists,
      ...(info.exists ? { savedDataDir: await readSavedDir(userCliPath) } : {}),
    });
  }
  if (platform !== "win32" && !env.DI_CONFIG_DIR?.trim() && env.DI_NO_SYSTEM_CLI_CONFIG !== "1") {
    const sysInfo = await inspectPath(SYSTEM_CLI_CONFIG_PATH);
    cliConfigs.push({
      scope: "system",
      path: SYSTEM_CLI_CONFIG_PATH,
      exists: sysInfo.exists,
      ...(sysInfo.exists ? { savedDataDir: await readSavedDir(SYSTEM_CLI_CONFIG_PATH) } : {}),
    });
  }

  const services: InventoryServiceItem[] = [];
  if (platform === "linux") {
    const sysPath = systemUnitPath(serviceName);
    const usrPath = userUnitPath(serviceName, env);
    services.push(
      {
        platform: "systemd",
        scope: "system",
        label: `${serviceName}.service`,
        unitPath: sysPath,
        exists: (await inspectPath(sysPath)).exists,
      },
      {
        platform: "systemd",
        scope: "user",
        label: `${serviceName}.service (user)`,
        unitPath: usrPath,
        exists: (await inspectPath(usrPath)).exists,
      },
    );
  } else if (platform === "darwin") {
    const plistPath = launchdPlistPath(serviceName, env);
    services.push({
      platform: "launchd",
      scope: "user",
      label: launchdLabel(serviceName),
      unitPath: plistPath,
      exists: (await inspectPath(plistPath)).exists,
    });
  }

  const trackedDataPaths: Array<{ label: string; rel: string; kind: "file" | "dir" }> = [
    { label: "服务配置", rel: "config/service.json", kind: "file" },
    { label: "飞书凭据", rel: "config/daemon.env", kind: "file" },
    { label: "全局模型", rel: "config/models.json", kind: "file" },
    { label: "全局密钥", rel: "config/auth.json", kind: "file" },
    { label: "模板目录", rel: "config/templates", kind: "dir" },
    { label: "用户映射", rel: "users.json", kind: "file" },
    { label: "单目录用户家目录", rel: "homes", kind: "dir" },
  ];
  const dataFiles: InventoryPathItem[] = [];
  for (const item of trackedDataPaths) {
    const fullPath = join(dataDir, item.rel);
    const info = await inspectPath(fullPath);
    dataFiles.push({
      label: item.label,
      path: fullPath,
      kind: item.kind,
      exists: info.exists,
      ...(info.mode ? { mode: info.mode } : {}),
    });
  }

  const userHome = env.HOME?.trim() || homedir();
  const cachePath = join(resolve(userHome), ".cache", "di");
  const cacheInfo = await inspectPath(cachePath);
  const cacheDir: InventoryPathItem = {
    label: "运行时与内置指南缓存",
    path: cachePath,
    kind: "dir",
    exists: cacheInfo.exists,
    ...(cacheInfo.mode ? { mode: cacheInfo.mode } : {}),
  };

  const osUsersResult = await readOsUsers(dataDir);
  if (osUsersResult.permissionDenied) permissionDenied = true;

  return {
    version: CLI_VERSION,
    platform,
    dataDir,
    dataDirExists: dataDirInfo.exists,
    ...(permissionDenied ? { permissionDenied: true } : {}),
    isolationMode,
    ...(isolationMode === "os-user" && isolationGroup ? { isolationGroup } : {}),
    binary: {
      path: binaryPath,
      standalone: binaryStandalone,
      exists: binaryInfo.exists,
    },
    cliConfigs,
    services,
    dataFiles,
    cacheDir,
    osUsers: osUsersResult.users,
  };
}

export function formatInstallInventory(inv: InstallInventory): string {
  const lines: string[] = [];
  const mark = (exists: boolean) => (exists ? "存在" : "未创建");

  lines.push(`DI v${inv.version} (${inv.platform} · isolation=${inv.permissionDenied ? "未知（权限不足）" : inv.isolationMode})`);
  if (inv.permissionDenied) {
    lines.push("  ! 权限不足，无法读取部分配置或用户映射；请使用 sudo di info 查看完整清单。");
  }
  lines.push("");
  lines.push("可执行文件:");
  lines.push(
    `  ${inv.binary.path}  [${inv.binary.standalone ? "独立单文件" : "开发/Node 运行态"} · ${mark(inv.binary.exists)}]`,
  );

  lines.push("");
  lines.push("本机 CLI 默认配置:");
  for (const cfg of inv.cliConfigs) {
    const extra = cfg.savedDataDir ? ` -> ${cfg.savedDataDir}` : "";
    lines.push(`  (${cfg.scope}) ${cfg.path}  [${mark(cfg.exists)}]${extra}`);
  }

  lines.push("");
  lines.push("后台服务注册:");
  const installedServices = inv.services.filter((s) => s.exists);
  if (installedServices.length === 0) {
    lines.push("  (未检测到已安装的 systemd / launchd 服务)");
  } else {
    for (const svc of installedServices) {
      lines.push(`  ${svc.label}  ${svc.unitPath}  [存在]`);
    }
  }

  lines.push("");
  lines.push(`数据目录: ${inv.dataDir}  [${mark(inv.dataDirExists)}]`);
  for (const file of inv.dataFiles) {
    if (!file.exists) continue;
    const modeTag = file.mode ? ` ${file.mode}` : "";
    lines.push(`  - ${file.label}: ${file.path}  [${file.kind}${modeTag}]`);
  }
  if (inv.dataDirExists && !inv.dataFiles.some((f) => f.exists)) {
    lines.push("  (目录为空或尚未初始化)");
  }

  if (inv.cacheDir?.exists) {
    const modeTag = inv.cacheDir.mode ? ` ${inv.cacheDir.mode}` : "";
    lines.push("");
    lines.push("本地缓存目录:");
    lines.push(`  - ${inv.cacheDir.label}: ${inv.cacheDir.path}  [dir${modeTag}]`);
  }

  if (inv.osUsers.length > 0) {
    lines.push("");
    lines.push("Linux 隔离账号 (os-user):");
    for (const u of inv.osUsers) {
      const origin = u.managed ? "DI 自动创建" : "外部 bind-os";
      lines.push(`  ${u.username} (uid=${u.uid}, ${u.userId})  ${u.homeDir}  [${origin} · ${mark(u.homeExists)}]`);
    }
  }

  return lines.join("\n");
}

export interface UninstallOptions extends CollectInventoryOptions {
  purgeData?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

export interface UninstallDeps {
  confirm?: (question: string) => Promise<boolean>;
  uninstallServiceFn?: (target: ServiceTarget) => Promise<string>;
  log?: (line: string) => void;
}

export interface UninstallResult {
  cancelled: boolean;
  dryRun: boolean;
  removedServices: string[];
  removedFiles: string[];
  removedDataDir: boolean;
  removedBinary: boolean;
  warnings: string[];
  preservedPaths: string[];
  managedOsUsers: InventoryOsUserItem[];
}

async function promptConfirmNoDefault(question: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(`${question} [y/N]: `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export async function runUninstall(
  options: UninstallOptions = {},
  deps: UninstallDeps = {},
): Promise<UninstallResult> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const uninstallServiceFn = deps.uninstallServiceFn ?? uninstallService;
  const inv = await collectInstallInventory(options);

  const installedServices = inv.services.filter((s) => s.exists);
  const existingCliConfigs = inv.cliConfigs.filter((c) => c.exists);
  const canRemoveBinary = inv.binary.standalone && inv.binary.exists;
  const willPurgeData = Boolean(options.purgeData && inv.dataDirExists);
  const managedOsUsers = inv.osUsers.filter((u) => u.managed);
  const preservedPaths: string[] = [];

  log("即将执行 DI 卸载计划：");
  log("");
  log("  将移除:");
  let nothingToRemove = true;
  for (const svc of installedServices) {
    nothingToRemove = false;
    log(`    - 后台服务: ${svc.label} (${svc.unitPath})`);
  }
  for (const cfg of existingCliConfigs) {
    nothingToRemove = false;
    log(`    - CLI 默认配置: ${cfg.path}`);
  }
  const hasCacheDir = Boolean(inv.cacheDir?.exists);
  if (hasCacheDir && inv.cacheDir) {
    nothingToRemove = false;
    log(`    - 本地缓存目录: ${inv.cacheDir.path}`);
  }
  if (willPurgeData) {
    nothingToRemove = false;
    log(`    - 数据目录 (--purge-data): ${inv.dataDir}`);
  }
  if (canRemoveBinary) {
    nothingToRemove = false;
    log(`    - 可执行文件: ${inv.binary.path}`);
  }
  if (nothingToRemove) {
    log("    (未检测到需要移除的已安装服务、配置文件或独立二进制)");
  }

  log("");
  log("  将保留:");
  if (!willPurgeData && inv.dataDirExists) {
    preservedPaths.push(inv.dataDir);
    log(`    - 数据目录: ${inv.dataDir}（如需一并删除请加 --purge-data）`);
  }
  if (!inv.binary.standalone) {
    log(`    - 当前运行在开发/Node 模式，不会删除 ${inv.binary.path}`);
  }
  if (inv.osUsers.length > 0) {
    for (const u of inv.osUsers) {
      preservedPaths.push(u.homeDir);
      log(`    - Linux 账号: ${u.username} (${u.homeDir}，${u.managed ? "DI 自动创建，不自动删除" : "外部 bind-os 账号"})`);
    }
  }
  if (inv.permissionDenied) {
    log("    - [提示] 当前权限无法读取 service.json 或 users.json，未能列出可能存在的受管 Linux 账号（建议使用 sudo di uninstall 查看完整清单）");
  }
  if (preservedPaths.length === 0 && inv.binary.standalone && !inv.permissionDenied) {
    log("    (无保留的数据目录或 Linux 账号)");
  }

  if (options.dryRun) {
    log("");
    log("预览模式 (--dry-run)：未做任何修改。");
    return {
      cancelled: false,
      dryRun: true,
      removedServices: [],
      removedFiles: [],
      removedDataDir: false,
      removedBinary: false,
      warnings: [],
      preservedPaths,
      managedOsUsers,
    };
  }

  if (nothingToRemove) {
    return {
      cancelled: false,
      dryRun: false,
      removedServices: [],
      removedFiles: [],
      removedDataDir: false,
      removedBinary: false,
      warnings: [],
      preservedPaths,
      managedOsUsers,
    };
  }

  if (!options.yes) {
    if (!deps.confirm && (!stdin.isTTY || !stdout.isTTY)) {
      throw new Error("非交互终端执行卸载请显式传入 --yes（或先使用 --dry-run 预览）。");
    }
    const ask = deps.confirm ?? promptConfirmNoDefault;
    const prompt = willPurgeData
      ? "确认卸载 DI 并永久删除上述数据目录？"
      : "确认卸载 DI？";
    const ok = await ask(prompt);
    if (!ok) {
      log("已取消卸载。");
      return {
        cancelled: true,
        dryRun: false,
        removedServices: [],
        removedFiles: [],
        removedDataDir: false,
        removedBinary: false,
        warnings: [],
        preservedPaths,
        managedOsUsers,
      };
    }
  }

  const removedServices: string[] = [];
  const removedFiles: string[] = [];
  const warnings: string[] = [];
  let serviceRemovalFailed = false;
  let removedDataDir = false;
  let removedBinary = false;

  if (willPurgeData) {
    await assertSafePurgeDataDir(inv.dataDir, inv, options.env);
  }

  for (const svc of installedServices) {
    try {
      const target = await resolveServiceTarget({
        dataDir: inv.dataDir,
        serviceName: options.serviceName ?? "di",
        scope: svc.scope,
        platform: inv.platform,
        env: options.env,
      });
      await uninstallServiceFn(target);
      removedServices.push(svc.unitPath);
      log(`✓ 已停止并移除后台服务: ${svc.label}`);
    } catch (error) {
      serviceRemovalFailed = true;
      const msg = `移除后台服务 ${svc.label} 失败: ${error instanceof Error ? error.message : String(error)}`;
      warnings.push(msg);
      log(`! ${msg}`);
    }
  }

  for (const cfg of existingCliConfigs) {
    try {
      await rm(cfg.path, { force: true });
      removedFiles.push(cfg.path);
      log(`✓ 已删除 CLI 默认配置: ${cfg.path}`);
    } catch (error) {
      const msg = `无法删除 ${cfg.path}（可手动执行 sudo rm -f ${cfg.path}）: ${error instanceof Error ? error.message : String(error)}`;
      warnings.push(msg);
      log(`! ${msg}`);
    }
  }

  if (hasCacheDir && inv.cacheDir) {
    try {
      await rm(inv.cacheDir.path, { recursive: true, force: true });
      removedFiles.push(inv.cacheDir.path);
      log(`✓ 已删除本地缓存目录: ${inv.cacheDir.path}`);
    } catch (error) {
      const msg = `无法删除缓存目录 ${inv.cacheDir.path}: ${error instanceof Error ? error.message : String(error)}`;
      warnings.push(msg);
      log(`! ${msg}`);
    }
  }

  if (willPurgeData) {
    if (serviceRemovalFailed) {
      const msg = `后台服务未能成功停止，已中止删除数据目录 ${inv.dataDir} 以避免破坏运行中进程；请先以 sudo 停止服务后重试。`;
      warnings.push(msg);
      log(`! ${msg}`);
    } else {
      try {
        await rm(inv.dataDir, { recursive: true, force: true });
        removedDataDir = true;
        log(`✓ 已删除数据目录: ${inv.dataDir}`);
      } catch (error) {
        const msg = `删除数据目录失败（可手动执行 sudo rm -rf ${inv.dataDir}）: ${error instanceof Error ? error.message : String(error)}`;
        warnings.push(msg);
        log(`! ${msg}`);
      }
    }
  }

  if (canRemoveBinary) {
    try {
      await rm(inv.binary.path, { force: true });
      removedBinary = true;
      log(`✓ 已删除可执行文件: ${inv.binary.path}`);
    } catch (error) {
      const msg = `无法删除 ${inv.binary.path}（可手动执行 sudo rm -f ${inv.binary.path}）: ${error instanceof Error ? error.message : String(error)}`;
      warnings.push(msg);
      log(`! ${msg}`);
    }
  }

  if (managedOsUsers.length > 0) {
    log("");
    log("提示：为避免误删用户文件，以下 DI 自动创建的 Linux 账号未被自动移除；如确认不再需要，可手动清理：");
    for (const u of managedOsUsers) {
      log(`  sudo userdel -r ${u.username}`);
    }
    if (inv.isolationGroup) {
      log(`  sudo groupdel ${inv.isolationGroup}   # 所有成员均移除后可执行`);
    }
  }

  log("");
  log(warnings.length === 0 ? "卸载完成。" : `卸载已完成，但有 ${warnings.length} 项需手动处理。`);

  return {
    cancelled: false,
    dryRun: false,
    removedServices,
    removedFiles,
    removedDataDir,
    removedBinary,
    warnings,
    preservedPaths,
    managedOsUsers,
  };
}

export function registerInstallManagementCommands(program: Command): void {
  program
    .command("info")
    .description("查看 DI 在本机的安装路径、写入文件、后台服务与托管 Linux 账号清单")
    .option("--data-dir <path>", "数据目录")
    .option("--name <name>", "服务名称（默认 di）", "di")
    .option("--json", "输出 JSON 格式")
    .action(async function (this: Command, options: { dataDir?: string; name: string; json?: boolean }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const inv = await collectInstallInventory({
        dataDir: options.dataDir ?? globals.dataDir,
        serviceName: options.name,
      });
      if (options.json) {
        console.log(JSON.stringify(inv, null, 2));
        return;
      }
      console.log(formatInstallInventory(inv));
    });

  program
    .command("uninstall")
    .description("卸载整套 DI（后台服务、CLI 默认配置与独立二进制；默认保留数据目录与 Linux 账号）")
    .option("--data-dir <path>", "数据目录")
    .option("--name <name>", "服务名称（默认 di）", "di")
    .option("--purge-data", "一并永久删除数据目录（含配置、凭据与单目录用户数据）")
    .option("--dry-run", "仅预览将移除和保留的清单，不做任何修改")
    .option("-y, --yes", "跳过交互确认")
    .action(async function (this: Command, options: {
      dataDir?: string;
      name: string;
      purgeData?: boolean;
      dryRun?: boolean;
      yes?: boolean;
    }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const result = await runUninstall({
        dataDir: options.dataDir ?? globals.dataDir,
        serviceName: options.name,
        purgeData: options.purgeData,
        dryRun: options.dryRun,
        yes: options.yes,
      });
      if (result.warnings.length > 0) process.exitCode = 1;
    });
}
