import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IdentityService, OsUserBinding, UserRecord } from "../../domain/identity/identity-service.js";

export interface LinuxIsolationSettings {
  userPrefix: string;
  homeBaseDir: string;
  group: string;
  shell: string;
}

export interface CommandRunnerResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (command: string, args: string[]) => CommandRunnerResult;

export interface LinuxUserProvisionerOptions {
  settings: LinuxIsolationSettings;
  platform?: NodeJS.Platform;
  getuid?: () => number;
  fileExists?: (path: string) => boolean;
  lstat?: (path: string) => { isSymbolicLink(): boolean; isDirectory(): boolean };
  commandExists?: (command: string) => boolean;
  runCommand?: CommandRunner;
}

const POSIX_USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const NOBODY_UID = 65534;

function isInsideDir(baseDir: string, targetPath: string, verifyRealpath = false): boolean {
  let resolvedBase = resolve(baseDir);
  let resolvedTarget = resolve(targetPath);
  if (verifyRealpath) {
    try {
      resolvedBase = realpathSync(resolvedBase);
      if (existsSync(resolvedTarget)) {
        resolvedTarget = realpathSync(resolvedTarget);
      } else {
        const parent = dirname(resolvedTarget);
        if (existsSync(parent)) {
          resolvedTarget = join(realpathSync(parent), resolvedTarget.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
        }
      }
    } catch {
      return false;
    }
  }
  const rel = relative(resolvedBase, resolvedTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function parseGroupGid(line: string): number | undefined {
  const parts = line.trim().split(":");
  if (parts.length < 3) return undefined;
  const gidStr = parts[2]!.trim();
  if (!/^\d+$/.test(gidStr)) return undefined;
  const gid = Number(gidStr);
  return Number.isSafeInteger(gid) && gid >= 0 ? gid : undefined;
}

function resolveCommandPath(command: string): string | undefined {
  if (isAbsolute(command)) {
    try {
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return undefined;
    }
  }
  const pathDirs = [
    ...(process.env.PATH ? process.env.PATH.split(delimiter) : []),
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
  ];
  const seen = new Set<string>();
  for (const dir of pathDirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const full = join(dir, command);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // continue searching
    }
  }
  return undefined;
}

function defaultCommandExists(command: string): boolean {
  return resolveCommandPath(command) !== undefined;
}

function defaultRunCommand(command: string, args: string[]): CommandRunnerResult {
  const resolved = resolveCommandPath(command) ?? command;
  const result = spawnSync(resolved, args, { encoding: "utf8" });
  if (result.error) {
    return { status: 127, stdout: "", stderr: result.error.message };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/**
 * 由不可变 DI userId 派生合法、无冲突的 POSIX Linux 用户名（总长 <= 24 字符）。
 * 例如 ("u_a1b2c3", "di_") -> "di_a1b2c3"。
 */
export function deriveLinuxUsername(userId: string, prefix = "di_"): string {
  const normalizedPrefix = prefix.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,11}$/.test(normalizedPrefix)) {
    throw new Error(`Linux 用户名前缀无效: ${prefix}`);
  }
  const stripped = userId.trim().toLowerCase().replace(/^u_/, "");
  const clean = stripped.replace(/[^a-z0-9_-]/g, "");
  const maxBody = Math.max(4, 24 - normalizedPrefix.length);
  const body = clean === stripped && clean.length >= 3 && clean.length <= maxBody
    ? clean
    : createHash("sha256").update(userId).digest("hex").slice(0, Math.min(12, maxBody));
  const candidate = `${normalizedPrefix}${body}`;
  if (!POSIX_USERNAME_PATTERN.test(candidate)) {
    throw new Error(`无法为 ${userId} 派生合法 Linux 用户名: ${candidate}`);
  }
  return candidate;
}

/** 解析 `getent passwd <name>` 的单行输出。 */
export function parsePasswdLine(line: string): Omit<OsUserBinding, "managed"> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(":");
  if (parts.length < 7) return undefined;
  const username = parts[0]!.trim();
  const uidStr = parts[2]!.trim();
  const gidStr = parts[3]!.trim();
  const homeDir = parts[5]!.trim();
  if (!username || !/^\d+$/.test(uidStr) || !/^\d+$/.test(gidStr) || !homeDir || !homeDir.startsWith("/")) {
    return undefined;
  }
  const uid = Number(uidStr);
  const gid = Number(gidStr);
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid < 0 || gid < 0) {
    return undefined;
  }
  return { username, uid, gid, homeDir };
}

export class LinuxUserProvisioner {
  private readonly settings: LinuxIsolationSettings;
  private readonly platform: NodeJS.Platform;
  private readonly getuid: () => number;
  private readonly fileExists: (path: string) => boolean;
  private readonly lstatFn: ((path: string) => { isSymbolicLink(): boolean; isDirectory(): boolean }) | undefined;
  private readonly commandExists: (command: string) => boolean;
  private readonly runCommand: CommandRunner;
  private readonly usingMockRunner: boolean;
  private readonly pending = new Map<string, Promise<OsUserBinding>>();

  constructor(options: LinuxUserProvisionerOptions) {
    this.settings = options.settings;
    this.platform = options.platform ?? process.platform;
    this.getuid = options.getuid ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
    this.fileExists = options.fileExists ?? existsSync;
    this.lstatFn = options.lstat ?? (options.runCommand ? undefined : lstatSync);
    this.usingMockRunner = Boolean(options.runCommand);
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.commandExists = options.commandExists ?? (
      options.runCommand
        ? (bin) => options.runCommand!("which", [bin]).status === 0
        : defaultCommandExists
    );
  }

  private mustSucceed(command: string, args: string[], action: string): CommandRunnerResult {
    const result = this.runCommand(command, args);
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(`${action}失败 (${command} ${args.join(" ")}): ${detail || `exit ${result.status}`}`);
    }
    return result;
  }

  /** 检查当前主机是否满足 Linux os-user 隔离前提。 */
  checkPrerequisites(): { ok: boolean; errors: string[]; warnings: string[] } {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (this.platform !== "linux") {
      errors.push(`Linux 系统用户隔离模式仅支持 Linux，当前系统为 ${this.platform}。`);
      return { ok: false, errors, warnings };
    }
    if (this.getuid() !== 0) {
      errors.push("os-user 模式的控制面进程需要以 root 权限运行，以便创建系统用户并按目标 UID 拉起降权 Worker。");
    }
    for (const bin of ["getent", "useradd", "groupadd", "setpriv"]) {
      if (!this.commandExists(bin)) {
        errors.push(`缺少必需的系统命令: ${bin}`);
      }
    }
    if (!this.fileExists(this.settings.shell)) {
      errors.push(`配置的用户登录 Shell 不存在: ${this.settings.shell}`);
    }
    if (!this.commandExists("passwd")) {
      warnings.push("未检测到 passwd 命令，新创建用户的密码锁定将依赖 useradd 默认锁定状态。");
    }
    return { ok: errors.length === 0, errors, warnings };
  }

  /** 通过 getent 查询系统已有 Linux 用户。 */
  lookupUser(username: string): Omit<OsUserBinding, "managed"> | undefined {
    if (!POSIX_USERNAME_PATTERN.test(username)) return undefined;
    const res = this.runCommand("getent", ["passwd", username]);
    if (res.status !== 0) return undefined;
    const firstLine = res.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
    return firstLine ? parsePasswdLine(firstLine) : undefined;
  }

  private ensureGroup(): number {
    let check = this.runCommand("getent", ["group", this.settings.group]);
    if (check.status !== 0) {
      this.mustSucceed("groupadd", ["--system", this.settings.group], `创建系统用户组 ${this.settings.group}`);
      check = this.runCommand("getent", ["group", this.settings.group]);
      if (check.status !== 0) {
        throw new Error(`已创建系统用户组 ${this.settings.group}，但无法通过 getent 查询其 GID。`);
      }
    }
    const firstLine = check.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
    const gid = firstLine ? parseGroupGid(firstLine) : undefined;
    if (gid === undefined || gid <= 0) {
      throw new Error(`安全拒绝：受管用户组 ${this.settings.group} 的 GID 非法 (${gid ?? "unknown"})。`);
    }
    return gid;
  }

  /**
   * 幂等确保指定 DI 用户已绑定真实 Linux 系统用户与 0700 家目录。
   * 并发请求按 userId 去重，避免重复执行 useradd。
   */
  async ensureProvisioned(userId: string, identity: IdentityService): Promise<OsUserBinding> {
    const existingPromise = this.pending.get(userId);
    if (existingPromise) return existingPromise;

    const task = this.ensureProvisionedInternal(userId, identity).finally(() => {
      this.pending.delete(userId);
    });
    this.pending.set(userId, task);
    return task;
  }

  private async ensureProvisionedInternal(userId: string, identity: IdentityService): Promise<OsUserBinding> {
    const record = await identity.findUser(userId);
    if (!record) throw new Error(`内部用户不存在: ${userId}`);

    if (record.osUser) {
      const current = this.lookupUser(record.osUser.username);
      if (!current) {
        throw new Error(`已绑定的 Linux 系统用户 ${record.osUser.username} 不存在于宿主机。`);
      }
      if (current.uid <= 0 || current.gid <= 0) {
        throw new Error(`安全拒绝：不允许以 root (uid=${current.uid}, gid=${current.gid}) 运行用户 ${userId}。`);
      }
      if (current.uid === NOBODY_UID) {
        throw new Error(`安全拒绝：不允许以共享低权限账号 ${current.username} (uid=${NOBODY_UID}) 运行用户 ${userId}。`);
      }
      if (record.osUser.managed && !isInsideDir(this.settings.homeBaseDir, current.homeDir, !this.usingMockRunner)) {
        throw new Error(`安全拒绝：受管用户 ${current.username} 的家目录 (${current.homeDir}) 超出受管目录 ${this.settings.homeBaseDir}。`);
      }
      if (this.lstatFn) {
        let info;
        try {
          info = this.lstatFn(current.homeDir);
        } catch (error) {
          throw new Error(`已绑定用户 ${current.username} 的家目录不可访问 (${current.homeDir}): ${error instanceof Error ? error.message : String(error)}`);
        }
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(`安全拒绝：已绑定用户 ${current.username} 的家目录 ${current.homeDir} 不是普通目录。`);
        }
      }
      if (current.uid !== record.osUser.uid || current.gid !== record.osUser.gid || current.homeDir !== record.osUser.homeDir) {
        const refreshed: OsUserBinding = { ...current, managed: record.osUser.managed };
        await identity.setOsUser(userId, refreshed);
        return refreshed;
      }
      return record.osUser;
    }

    if (this.platform !== "linux") {
      throw new Error(`Linux 系统用户自动供给仅支持 Linux，当前系统为 ${this.platform}。`);
    }
    if (this.getuid() !== 0) {
      throw new Error("创建 Linux 系统用户需要 root 权限（控制面服务须以 root 运行）。");
    }

    const username = deriveLinuxUsername(userId, this.settings.userPrefix);
    let systemUser = this.lookupUser(username);
    const existedBefore = Boolean(systemUser);
    const groupGid = this.ensureGroup();
    if (!systemUser) {
      if (!this.usingMockRunner && !this.fileExists(this.settings.homeBaseDir)) {
        mkdirSync(this.settings.homeBaseDir, { recursive: true, mode: 0o755 });
      }
      this.mustSucceed(
        "useradd",
        [
          "--create-home",
          "-K",
          "UMASK=077",
          "--base-dir",
          this.settings.homeBaseDir,
          "--shell",
          this.settings.shell,
          "--gid",
          this.settings.group,
          "--comment",
          `DI User ${userId}`,
          username,
        ],
        `创建 Linux 系统用户 ${username}`,
      );
      // 尽力锁定密码，禁止密码 SSH 登录
      this.runCommand("passwd", ["-l", username]);
      systemUser = this.lookupUser(username);
      if (!systemUser) {
        throw new Error(`已创建 Linux 用户 ${username}，但无法通过 getent 查询其 UID/GID。`);
      }
    }

    if (systemUser.uid <= 0 || systemUser.gid <= 0) {
      throw new Error(`安全拒绝：派生用户 ${username} 的 UID/GID 非法 (${systemUser.uid}:${systemUser.gid})。`);
    }
    if (existedBefore) {
      if (systemUser.uid < 1000 || systemUser.uid === NOBODY_UID) {
        throw new Error(`安全拒绝：派生用户名 ${username} 与系统账号 (uid=${systemUser.uid}) 冲突，拒绝自动接管。`);
      }
      if (systemUser.gid !== groupGid) {
        throw new Error(
          `安全拒绝：宿主机已存在用户 ${username}，其主 GID (${systemUser.gid}) 与受管用户组 ${this.settings.group} (${groupGid}) 不一致，拒绝自动接管。`,
        );
      }
      if (!isInsideDir(this.settings.homeBaseDir, systemUser.homeDir, !this.usingMockRunner)) {
        throw new Error(
          `安全拒绝：宿主机已存在用户 ${username}，其家目录 (${systemUser.homeDir}) 不在受管目录 ${this.settings.homeBaseDir} 下，拒绝自动接管。`,
        );
      }
      const existingByName = await identity.findUserByOsUsername(username);
      const existingByUid = await identity.findUserByOsUid(systemUser.uid);
      if ((existingByName && existingByName.userId !== userId) || (existingByUid && existingByUid.userId !== userId)) {
        throw new Error(`安全拒绝：Linux 用户 ${username} (uid=${systemUser.uid}) 已绑定到其他 DI 用户。`);
      }
    }

    // 在执行 root chown/chmod 前严格校验家目录存在且非符号链接，防止指向宿主机敏感路径
    if (this.lstatFn) {
      let info;
      try {
        info = this.lstatFn(systemUser.homeDir);
      } catch (error) {
        throw new Error(`安全拒绝：家目录路径 ${systemUser.homeDir} 不存在或无法访问: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`安全拒绝：家目录路径 ${systemUser.homeDir} 不是普通目录（可能是符号链接）。`);
      }
    }

    // 强制受管用户家目录权限 0700，确保跨用户内核隔离
    this.mustSucceed("chown", [`${systemUser.uid}:${systemUser.gid}`, systemUser.homeDir], `设置家目录属主 ${systemUser.homeDir}`);
    this.mustSucceed("chmod", ["0700", systemUser.homeDir], `设置家目录 0700 权限 ${systemUser.homeDir}`);

    const binding: OsUserBinding = { ...systemUser, managed: true };
    await identity.setOsUser(userId, binding);
    return binding;
  }

  private assertBindableOsUser(
    username: string,
    found: Omit<OsUserBinding, "managed">,
    options: { allowSystemUid?: boolean },
  ): void {
    if (found.uid <= 0 || found.gid <= 0) {
      throw new Error(`安全拒绝：禁止将 DI 用户绑定到 root 账号或 root 组 (uid=${found.uid}, gid=${found.gid})。`);
    }
    if (found.uid === NOBODY_UID) {
      throw new Error(`安全拒绝：禁止将 DI 用户绑定到共享低权限账号 ${username} (uid=${NOBODY_UID})。`);
    }
    if (!options.allowSystemUid && found.uid < 1000) {
      throw new Error(
        `安全拒绝：${username} 的 UID 为 ${found.uid}（< 1000 系统账号）。如确需绑定请显式传入 --allow-system-uid。`,
      );
    }
    if (this.lstatFn) {
      try {
        const info = this.lstatFn(found.homeDir);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(`安全拒绝：Linux 用户 ${username} 的家目录 ${found.homeDir} 不是有效目录。`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new Error(`Linux 用户 ${username} 的家目录不存在: ${found.homeDir}`);
        }
        throw error;
      }
    }
  }

  /** 将 DI 用户显式绑定到宿主机已有的普通 Linux 账号（不修改其密码或既有家目录权限）。 */
  async bindExistingUser(
    userId: string,
    username: string,
    identity: IdentityService,
    options: { allowSystemUid?: boolean } = {},
  ): Promise<OsUserBinding> {
    if (!POSIX_USERNAME_PATTERN.test(username)) {
      throw new Error(`Linux 用户名格式无效: ${username}`);
    }
    const found = this.lookupUser(username);
    if (!found) {
      throw new Error(`宿主机不存在 Linux 用户: ${username}`);
    }
    this.assertBindableOsUser(username, found, options);
    const binding: OsUserBinding = { ...found, managed: false };
    await identity.setOsUser(userId, binding);
    return binding;
  }

  /** 为宿主机已有的普通 Linux 用户创建新的 DI 用户并完成绑定（适合纯终端用户接入）。 */
  async createUserForExistingOsUser(
    username: string,
    identity: IdentityService,
    options: { allowSystemUid?: boolean; displayName?: string } = {},
  ): Promise<{ user: UserRecord; osUser: OsUserBinding }> {
    if (!POSIX_USERNAME_PATTERN.test(username)) {
      throw new Error(`Linux 用户名格式无效: ${username}`);
    }
    const found = this.lookupUser(username);
    if (!found) {
      throw new Error(`宿主机不存在 Linux 用户: ${username}`);
    }
    this.assertBindableOsUser(username, found, options);
    const osUser: OsUserBinding = { ...found, managed: false };
    const user = await identity.createUserWithOsBinding(osUser, options.displayName);
    return { user, osUser };
  }
}
