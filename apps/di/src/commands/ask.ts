import { stdin } from "node:process";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Command } from "commander";
import { LinuxUserProvisioner, PiService, type IncomingAttachment, type OutgoingMessage } from "@di/core";
import { CliAdapter } from "../channels/cli/cli-adapter.js";
import { applyEffectiveEnvToProcess } from "../config/env-file.js";
import { resolveEffectiveDataDir } from "../config/cli-defaults.js";
import { loadServiceConfig } from "../config/service-config.js";
import { tryAskViaLocalControl } from "../service/local-control.js";
import { resolveDaemonExecArgs } from "../service/service-manager.js";

const MAX_STDIN_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 30 * 1024 * 1024;

async function readStdin(): Promise<string> {
  stdin.setEncoding("utf8");
  let value = "";
  for await (const chunk of stdin) {
    value += chunk;
    if (Buffer.byteLength(value, "utf8") > MAX_STDIN_BYTES) throw new Error("stdin 输入超过 10 MiB 限制。");
  }
  return value.trim();
}

function mimeFromName(name: string): string {
  const extension = name.toLowerCase().split(".").pop();
  const types: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
    txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv",
    pdf: "application/pdf", html: "text/html", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml",
    js: "text/javascript", ts: "text/typescript", py: "text/x-python", zip: "application/zip",
  };
  return (extension && types[extension]) || "application/octet-stream";
}

async function loadAttachments(paths: string[]): Promise<IncomingAttachment[]> {
  if (paths.length > MAX_ATTACHMENTS) throw new Error(`一次最多提供 ${MAX_ATTACHMENTS} 个附件。`);
  const attachments: IncomingAttachment[] = [];
  let total = 0;
  for (const value of paths) {
    const path = resolve(value);
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`附件不是普通文件: ${value}`);
    if (info.size > MAX_ATTACHMENT_BYTES) throw new Error(`附件超过 20 MiB: ${value}`);
    total += info.size;
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("附件总大小超过 30 MiB。");
    const data = await readFile(path);
    const mimeType = mimeFromName(path);
    attachments.push({
      type: mimeType.startsWith("image/") ? "image" : "file",
      name: basename(path),
      mimeType,
      size: data.length,
      data: data.toString("base64"),
    });
  }
  return attachments;
}

function failed(message: OutgoingMessage): boolean {
  return message.status?.state === "error" || /失败|错误|无权限|已禁用/.test(message.title ?? "");
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:EACCES|EPERM)\b|permission denied/i.test(message);
}

export function registerAskCommand(program: Command): void {
  program
    .command("ask")
    .description("执行一次对话、Slash Command 或直接 Shell，输出最终结果后退出")
    .argument("[message...]", "消息内容；省略时从 stdin 读取")
    .option("--data-dir <path>", "数据目录")
    .option("--env-file <path>", "执行前加载的环境变量文件")
    .option("--user <ref>", "指定执行用户（userId、账号名、Linux 用户名或 platform:instance:id；os-user 下普通用户仅限本人）")
    .option("--stdin", "强制从 stdin 读取并追加到消息前")
    .option("--json", "将 OutgoingMessage 输出为单行 JSON")
    .option("--no-session", "使用内存 Session，不保存本次独立任务")
    .option("--model <provider/model>", "指定本次独立任务的模型，不修改默认模型")
    .option("--thinking <level>", "指定本次独立任务的思考等级，不修改默认值")
    .option("--file <path>", "附加本地文件；可重复指定", (value, previous?: string[]) => [...(previous ?? []), value])
    .action(async function (this: Command, message: string[], options: {
      dataDir?: string;
      envFile?: string;
      user?: string;
      stdin?: boolean;
      json?: boolean;
      session?: boolean;
      model?: string;
      thinking?: string;
      file?: string[];
    }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const rawDataDir = options.dataDir ?? globals.dataDir;
      if (options.envFile) {
        await applyEffectiveEnvToProcess({ dataDir: rawDataDir, envFile: options.envFile });
      }
      const dataDir = resolveEffectiveDataDir(rawDataDir, process.env);
      const hasPipe = !stdin.isTTY;
      const shouldReadStdin = Boolean(options.stdin) || hasPipe;
      if (options.stdin && stdin.isTTY) throw new Error("--stdin 需要管道或重定向输入。");
      const piped = shouldReadStdin ? await readStdin() : "";
      const argument = message.join(" ").trim();
      const prompt = [piped, argument].filter(Boolean).join("\n\n");
      // 附件严格在调用者自身进程与权限下读取，避免控制面代读任意路径
      const attachments = await loadAttachments(options.file ?? []);
      if (!prompt && attachments.length === 0) throw new Error("缺少消息内容或附件。请提供参数、stdin 或 --file。");

      const cli = new CliAdapter({ message: prompt, output: options.json ? "json" : "text", attachments });
      const requestContext = cli.createRequestContext();
      const ephemeral = options.session === false;

      // 1. 优先复用运行中的控制面（di daemon 本地 Unix Socket）：
      //    已绑定普通 Linux 用户经每用户 0400 令牌认证锁定为本人角色，root 可选 --user 降权执行，
      //    与飞书等渠道共用同一套 os-user 隔离 Worker 与零密钥代理。
      if (!options.envFile) {
        const viaControl = await tryAskViaLocalControl({
          dataDir,
          targetUser: options.user,
          text: prompt,
          attachments,
          model: options.model,
          thinking: options.thinking,
          ephemeral,
          context: requestContext,
        });
        if (viaControl.handled) {
          cli.render(viaControl.message);
          if (failed(viaControl.message)) process.exitCode = 1;
          return;
        }
      }

      // 2. 控制面未运行时的统一降级：同样遵守 service.json 中的 isolation.mode。
      let serviceConfig;
      try {
        await applyEffectiveEnvToProcess({ dataDir, envFile: options.envFile });
        serviceConfig = await loadServiceConfig({ dataDir }, process.env);
      } catch (error) {
        if (isPermissionError(error)) {
          throw new Error(
            `无法直接读取数据目录配置 (${dataDir})，且本地控制面服务未运行。\n若当前服务器启用了 os-user 隔离模式，请让管理员先启动服务（di service start）。`,
          );
        }
        throw error;
      }

      let osUserIsolation;
      if (serviceConfig.isolation.mode === "os-user") {
        const provisioner = new LinuxUserProvisioner({ settings: serviceConfig.isolation });
        const prereq = provisioner.checkPrerequisites();
        if (!prereq.ok) {
          const isNonRoot = typeof process.getuid === "function" && process.getuid() !== 0;
          if (isNonRoot) {
            throw new Error(
              "当前服务启用了 os-user 隔离模式，但控制面服务未运行；普通 Linux 用户无法直接读取全局配置，请让管理员先启动服务（di service start）。",
            );
          }
          throw new Error(`无法以 Linux 系统用户隔离模式 (os-user) 执行 di ask：\n- ${prereq.errors.join("\n- ")}`);
        }
        osUserIsolation = {
          settings: serviceConfig.isolation,
          execArgs: resolveDaemonExecArgs(),
          idleWorkerTimeoutMs: serviceConfig.isolation.idleWorkerTimeoutMs,
          provisioner,
          onWorkerLog: (uid: string, line: string) => console.error(`[worker:${uid}] ${line}`),
        };
      }

      const service = new PiService({
        dataDir,
        sessionMode: ephemeral ? "memory" : "persistent",
        browser: serviceConfig.browser,
        ...(osUserIsolation ? { osUserIsolation } : {}),
      });
      try {
        const user = options.user?.trim()
          ? await service.identity.resolveUserReference(options.user)
          : await service.getLocalUser();
        const result = await service.executeAsk({
          user,
          text: prompt,
          attachments,
          model: options.model,
          thinking: options.thinking,
          ephemeral,
          context: requestContext,
        });
        cli.render(result);
        if (failed(result)) process.exitCode = 1;
      } finally {
        await cli.shutdown();
        await service.shutdown();
      }
    });
}
