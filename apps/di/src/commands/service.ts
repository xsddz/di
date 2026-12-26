import type { Command } from "commander";
import { resolveEffectiveDataDir, saveDefaultDataDir } from "../config/cli-defaults.js";
import { loadServiceConfig } from "../config/service-config.js";
import {
  controlService,
  installService,
  renderServiceDefinition,
  resolveServiceTarget,
  showServiceStatus,
  streamServiceLogs,
  uninstallService,
  type ServiceScope,
} from "../service/service-manager.js";

interface CommonServiceOptions {
  dataDir?: string;
  name?: string;
  system?: boolean;
  user?: boolean;
}

function resolveScopeOption(options: CommonServiceOptions): ServiceScope | undefined {
  if (options.system && options.user) {
    throw new Error("不能同时指定 --system 与 --user。");
  }
  if (options.system) return "system";
  if (options.user) return "user";
  return undefined;
}

async function resolveTargetFromCommand(
  command: Command,
  options: CommonServiceOptions & { runAs?: string; exec?: string; readIsolationFromConfig?: boolean },
) {
  const globals = command.optsWithGlobals() as { dataDir?: string };
  const dataDir = resolveEffectiveDataDir(options.dataDir ?? globals.dataDir, process.env);
  let osUserIsolation = false;
  if (options.readIsolationFromConfig) {
    try {
      const config = await loadServiceConfig({ dataDir }, process.env);
      osUserIsolation = config.isolation.mode === "os-user";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const msg = error instanceof Error ? error.message : String(error);
      if (code === "EACCES" || code === "EPERM" || /\b(?:EACCES|EPERM)\b|permission denied/i.test(msg)) {
        throw new Error(`无权限读取服务配置 (${dataDir}/config/service.json)。若启用了 os-user 隔离模式，请使用 sudo di service install 执行。`);
      }
      if (code !== "ENOENT") {
        throw error;
      }
      // 仅在 service.json 尚未初始化 (ENOENT) 时保持默认 none
    }
  }
  return resolveServiceTarget({
    dataDir,
    serviceName: options.name,
    scope: resolveScopeOption(options),
    runAsUser: options.runAs,
    osUserIsolation,
    execPath: options.exec,
  });
}

function positiveLines(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("日志行数必须是正整数。");
  return parsed;
}

export function registerServiceCommand(program: Command): void {
  const service = program
    .command("service")
    .description("管理后台守护进程（Linux systemd 系统级默认 / macOS launchd）")
    .option("--data-dir <path>", "数据目录")
    .option("--name <name>", "服务名称（默认 di）", "di")
    .option("--system", "强制使用 Linux 系统级 systemd（/etc/systemd/system）")
    .option("--user", "强制使用 Linux 用户级 systemd（~/.config/systemd/user）");
  service.action(() => service.outputHelp());

  service.command("install")
    .description("安装并注册后台守护进程（Linux 默认系统级 systemd，macOS 为 launchd）")
    .option("--no-start", "仅写入并启用自启，暂不立即启动")
    .option("--run-as <user>", "Linux 系统级服务运行账号（默认当前用户或 SUDO_USER）")
    .option("--exec <path>", "显式指定 di 可执行文件路径")
    .option("--print", "仅打印生成的服务定义内容，不写入系统")
    .action(async function (this: Command, options: {
      start: boolean;
      runAs?: string;
      exec?: string;
      print?: boolean;
    }) {
      const parentOpts = this.optsWithGlobals() as CommonServiceOptions;
      const target = await resolveTargetFromCommand(this, {
        ...parentOpts,
        ...options,
        readIsolationFromConfig: true,
      });
      if (options.print) {
        console.log(renderServiceDefinition(target));
        return;
      }
      const result = await installService(target, { start: options.start });
      // 同步记住本机默认 dataDir，后续 di status / channel / admin 免输 --data-dir
      try {
        await saveDefaultDataDir(target.dataDir);
      } catch {
        // 用户级默认文件写入失败时不阻断系统级保存
      }
      if (target.platform === "systemd" && target.scope === "system" && typeof process.getuid === "function" && process.getuid() === 0) {
        try {
          await saveDefaultDataDir(target.dataDir, { system: true });
        } catch {
          // 非关键步骤失败不阻断服务安装
        }
      }
      console.log(`已安装后台服务：${result.target.label}`);
      console.log(`  服务文件：${result.target.unitPath}`);
      console.log(`  数据目录：${result.target.dataDir}`);
      if (result.target.runAsUser) console.log(`  运行账号：${result.target.runAsUser}`);
      if (result.target.osUserIsolation) {
        console.log("  隔离模式：os-user（控制面以 root 仅负责调度与代理，用户对话/Shell/Extension 均按各自 Linux UID 降权执行）");
      }
      if (result.started) {
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        const live = await showServiceStatus(result.target).catch((error) => ({
          active: false,
          output: error instanceof Error ? error.message : String(error),
        }));
        if (live.active) {
          console.log("  运行状态：已启动并稳定运行（已开启开机自启）");
        } else {
          console.log("  运行状态：[警告] 已注册但启动后未保持运行，请检查日志：");
          if (live.output) console.log(live.output);
          console.log("  排查命令：di service logs -n 50");
          process.exitCode = 1;
        }
      } else {
        console.log("  运行状态：已开启开机自启（尚未启动）");
      }
      console.log("");
      console.log("常用管理命令：");
      console.log("  di service status     查看服务状态");
      console.log("  di service logs -f    实时查看运行日志");
      console.log("  di service reload     新增/修改飞书机器人后热重载（不断线）");
      if (result.target.platform === "systemd" && result.target.scope === "system") {
        console.log(`  systemctl status ${result.target.serviceName}   （原生 systemd 命令同样可用）`);
      }
    });

  for (const [cmd, desc] of [
    ["start", "启动后台守护进程"],
    ["stop", "停止后台守护进程"],
    ["restart", "重启后台守护进程"],
    ["reload", "热重载多机器人配置（在线会话不断线）"],
  ] as const) {
    service.command(cmd)
      .description(desc)
      .action(async function (this: Command) {
        const parentOpts = this.optsWithGlobals() as CommonServiceOptions;
        const target = await resolveTargetFromCommand(this, parentOpts);
        console.log(await controlService(target, cmd));
      });
  }

  service.command("status")
    .description("查看后台守护进程状态")
    .action(async function (this: Command) {
      const parentOpts = this.optsWithGlobals() as CommonServiceOptions;
      const target = await resolveTargetFromCommand(this, parentOpts);
      const status = await showServiceStatus(target);
      console.log(status.output);
      if (!status.active) process.exitCode = 1;
    });

  service.command("logs")
    .description("查看后台守护进程日志")
    .option("-f, --follow", "持续跟踪新日志输出")
    .option("-n, --lines <count>", "显示的最近日志行数", positiveLines, 100)
    .action(async function (this: Command, options: { follow?: boolean; lines: number }) {
      const parentOpts = this.optsWithGlobals() as CommonServiceOptions;
      const target = await resolveTargetFromCommand(this, parentOpts);
      await streamServiceLogs(target, { follow: options.follow, lines: options.lines });
    });

  service.command("uninstall")
    .description("仅停止并移除后台服务注册（保留 di 二进制与数据目录）")
    .action(async function (this: Command) {
      const parentOpts = this.optsWithGlobals() as CommonServiceOptions;
      const target = await resolveTargetFromCommand(this, parentOpts);
      console.log(await uninstallService(target));
    });
}
