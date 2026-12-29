/**
 * Chromium / Chrome 跨平台探测、健康诊断与受控无头启动器：
 * - 按优先级自动探测宿主机已有 Chromium/Chrome（不向 dist/di 打包任何浏览器内核）；
 * - 启动时构造纯净最小环境变量、随机调试端口（--remote-debugging-port=0）与独立进程组；
 * - 若在容器/受限 Linux 内核遇到 userns 沙箱限制，自动仅重试一次 --no-sandbox；
 * - 退出时终止整个进程组（SIGTERM -> SIGKILL），杜绝僵尸 Chrome 占用低配 VPS 内存。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BrowserConfig, BrowserDiagnosticInfo, BrowserViewport } from "../../ports/browser/browser.js";
import { resolveCdpWebSocketUrl } from "./cdp-client.js";

const DEFAULT_SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const LAUNCH_TIMEOUT_MS = 15_000;

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(binaryName: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathValue = env.PATH ?? DEFAULT_SAFE_PATH;
  const separator = process.platform === "win32" ? ";" : ":";
  for (const dir of pathValue.split(separator)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, binaryName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** 按优先级探测宿主机可用的 Chromium / Chrome 可执行文件路径。 */
export function detectBrowserExecutable(
  configuredPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = configuredPath?.trim() || env.DI_BROWSER_EXECUTABLE?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    if (!isExecutableFile(resolved)) {
      throw new Error(`指定的浏览器可执行文件不存在或无执行权限：${resolved}`);
    }
    return resolved;
  }

  if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
    for (const candidate of macCandidates) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const pathNames = [
    "chrome-headless-shell",
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
  ];
  for (const name of pathNames) {
    const found = findInPath(name, env);
    if (found) return found;
  }

  if (process.platform === "linux") {
    const linuxAbsolute = [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/snap/bin/chromium",
    ];
    for (const candidate of linuxAbsolute) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return undefined;
}

export function readBrowserVersion(executablePath: string): string | undefined {
  try {
    const res = spawnSync(executablePath, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
    const firstLine = out.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return firstLine || undefined;
  } catch {
    return undefined;
  }
}

export function checkLinuxCjkFonts(): boolean | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const res = spawnSync("fc-list", [":lang=zh"], {
      encoding: "utf8",
      timeout: 4_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0) return undefined;
    return (res.stdout ?? "").trim().length > 0;
  } catch {
    return undefined;
  }
}

export interface LaunchedChromium {
  wsUrl: string;
  executablePath: string;
  close(): Promise<void>;
}

export interface LaunchChromiumOptions {
  executablePath?: string;
  userHomeDir: string;
  persistProfile: boolean;
  viewport: BrowserViewport;
  timeoutMs?: number;
}

function buildCleanBrowserEnv(homeDir: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: homeDir,
    PATH: process.env.PATH || DEFAULT_SAFE_PATH,
    LANG: process.env.LANG || "C.UTF-8",
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
  };
  if (process.env.TZ) env.TZ = process.env.TZ;
  return env;
}

function buildChromiumArgs(profileDir: string, viewport: BrowserViewport, noSandbox: boolean): string[] {
  const args = [
    "--headless=new",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    `--window-size=${viewport.width},${viewport.height}`,
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--hide-scrollbars",
    "--password-store=basic",
    "--use-mock-keychain",
  ];
  if (noSandbox) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  args.push("about:blank");
  return args;
}

function isSandboxFailure(stderr: string): boolean {
  return /No usable sandbox|setuid_sandbox|SUID sandbox|zygote|user namespaces|Running as root without --no-sandbox/i.test(stderr);
}

function killChromiumProcess(child: ChildProcess, detached: boolean): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveKill) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      resolveKill();
    };
    child.once("exit", finish);

    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (detached && child.pid && process.platform !== "win32") {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        // 进程已退出
      }
    };

    signalGroup("SIGTERM");
    const hardTimer = setTimeout(() => {
      signalGroup("SIGKILL");
      finish();
    }, 1_500);
    hardTimer.unref?.();
  });
}

async function spawnOnce(
  executablePath: string,
  profileDir: string,
  viewport: BrowserViewport,
  homeDir: string,
  noSandbox: boolean,
  timeoutMs: number,
): Promise<{ child: ChildProcess; wsUrl: string; detached: boolean }> {
  const detached = process.platform !== "win32";
  const args = buildChromiumArgs(profileDir, viewport, noSandbox);
  const child = spawn(executablePath, args, {
    cwd: homeDir,
    env: buildCleanBrowserEnv(homeDir),
    detached,
    stdio: ["ignore", "ignore", "pipe"],
  });

  const stderrChunks: string[] = [];
  let stderrBytes = 0;

  return new Promise((resolveSpawn, rejectSpawn) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void killChromiumProcess(child, detached);
      rejectSpawn(new Error(`启动无头浏览器超时（${timeoutMs}ms）。stderr: ${stderrChunks.join("").slice(-500)}`));
    }, timeoutMs);
    timer.unref?.();

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectSpawn(err);
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderrBytes < 16_384) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(chunk) ??
        /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrChunks.join(""));
      if (match?.[1] && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveSpawn({ child, wsUrl: match[1], detached });
      }
    });

    child.once("error", (err) => fail(new Error(`无法启动浏览器进程 ${executablePath}: ${err.message}`)));
    child.once("exit", (code, signal) => {
      const stderrText = stderrChunks.join("").trim();
      const err = new Error(
        `无头浏览器提前退出（${signal ? `signal ${signal}` : `code ${code}`}）${stderrText ? `: ${stderrText.slice(-500)}` : ""}`,
      );
      (err as Error & { stderrText?: string }).stderrText = stderrText;
      fail(err);
    });
  });
}

/** 按需启动单个用户的独立无头 Chromium，并在关闭时清理进程组（非持久化时一并清理临时 Profile）。 */
export async function launchHeadlessChromium(options: LaunchChromiumOptions): Promise<LaunchedChromium> {
  const executablePath = detectBrowserExecutable(options.executablePath);
  if (!executablePath) {
    throw new Error(
      "未找到可用的 Chromium / Chrome 浏览器。请先在宿主机安装（例如 Debian/Ubuntu：sudo apt install -y chromium fonts-noto-cjk），或在 service.json 中配置 browser.executablePath / browser.mode = \"remote\"。",
    );
  }

  let profileDir: string;
  let tempProfile = false;
  if (options.persistProfile) {
    profileDir = join(options.userHomeDir, ".cache", "di", "browser-profile");
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await chmod(profileDir, 0o700).catch(() => undefined);
  } else {
    profileDir = await mkdtemp(join(tmpdir(), "di-browser-profile-"));
    await chmod(profileDir, 0o700).catch(() => undefined);
    tempProfile = true;
  }

  const timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;
  const forceNoSandbox =
    process.platform === "linux" &&
    (process.env.DI_BROWSER_NO_SANDBOX === "1" || (typeof process.getuid === "function" && process.getuid() === 0));

  let launched: { child: ChildProcess; wsUrl: string; detached: boolean };
  try {
    try {
      launched = await spawnOnce(executablePath, profileDir, options.viewport, options.userHomeDir, forceNoSandbox, timeoutMs);
    } catch (error) {
      const stderrText = (error as Error & { stderrText?: string }).stderrText ?? (error instanceof Error ? error.message : "");
      if (process.platform === "linux" && !forceNoSandbox && isSandboxFailure(stderrText)) {
        launched = await spawnOnce(executablePath, profileDir, options.viewport, options.userHomeDir, true, timeoutMs);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (tempProfile) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }

  let closed = false;
  return {
    wsUrl: launched.wsUrl,
    executablePath,
    async close() {
      if (closed) return;
      closed = true;
      await killChromiumProcess(launched.child, launched.detached);
      if (tempProfile) {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

/** 供 di doctor [--probe] 调用的浏览器运行环境诊断。 */
export async function diagnoseBrowserEnvironment(
  config: BrowserConfig,
  options: { probe?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<BrowserDiagnosticInfo> {
  const warnings: string[] = [];

  if (config.mode === "remote") {
    if (!config.cdpUrl?.trim()) {
      return {
        mode: "remote",
        available: false,
        warnings,
        error: "browser.mode = \"remote\" 但未配置 browser.cdpUrl。",
      };
    }
    if (!options.probe) {
      return {
        mode: "remote",
        available: true,
        cdpUrl: config.cdpUrl,
        warnings,
      };
    }
    try {
      const resolved = await resolveCdpWebSocketUrl(config.cdpUrl, {
        authToken: config.cdpAuthToken,
        timeoutMs: 8_000,
      });
      return {
        mode: "remote",
        available: true,
        cdpUrl: config.cdpUrl,
        version: resolved.browserVersion,
        warnings,
      };
    } catch (error) {
      return {
        mode: "remote",
        available: false,
        cdpUrl: config.cdpUrl,
        warnings,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  let executablePath: string | undefined;
  try {
    executablePath = detectBrowserExecutable(config.executablePath, options.env);
  } catch (error) {
    return {
      mode: "local",
      available: false,
      warnings,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (!executablePath) {
    return {
      mode: "local",
      available: false,
      warnings,
      error: "未检测到可用的 Chromium / Chrome（建议在 Linux 执行 sudo apt install -y chromium fonts-noto-cjk，或改用 remote CDP 模式）。",
    };
  }

  const version = readBrowserVersion(executablePath);
  const hasCjkFonts = checkLinuxCjkFonts();
  if (hasCjkFonts === false) {
    warnings.push("未检测到中文字体，中文网页截图可能出现方块乱码；建议安装 fonts-noto-cjk。");
  }

  if (options.probe) {
    const probeHome = await mkdtemp(join(tmpdir(), "di-browser-probe-"));
    try {
      const launched = await launchHeadlessChromium({
        executablePath,
        userHomeDir: probeHome,
        persistProfile: false,
        viewport: config.viewport,
        timeoutMs: 12_000,
      });
      await launched.close();
    } catch (error) {
      return {
        mode: "local",
        available: false,
        executablePath,
        version,
        hasCjkFonts,
        warnings,
        error: `无头浏览器启动试跑失败：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      await rm(probeHome, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    mode: "local",
    available: true,
    executablePath,
    version,
    hasCjkFonts,
    warnings,
  };
}
