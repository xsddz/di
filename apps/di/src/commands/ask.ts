import { stdin } from "node:process";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Command } from "commander";
import { PiService, type IncomingAttachment, type OutgoingMessage } from "@di/core";
import { CliAdapter } from "../channels/cli/cli-adapter.js";
import { applyEffectiveEnvToProcess } from "../config/env-file.js";
import { resolveEffectiveDataDir } from "../config/cli-defaults.js";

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
  return message.status?.state === "error" || /失败|错误/.test(message.title ?? "");
}

export function registerAskCommand(program: Command): void {
  program
    .command("ask")
    .description("执行一次对话、Slash Command 或直接 Shell，输出最终结果后退出")
    .argument("[message...]", "消息内容；省略时从 stdin 读取")
    .option("--data-dir <path>", "数据目录")
    .option("--env-file <path>", "执行前加载的环境变量文件")
    .option("--stdin", "强制从 stdin 读取并追加到消息前")
    .option("--json", "将 OutgoingMessage 输出为单行 JSON")
    .option("--no-session", "使用内存 Session，不保存本次独立任务")
    .option("--model <provider/model>", "指定本次独立任务的模型，不修改默认模型")
    .option("--thinking <level>", "指定本次独立任务的思考等级，不修改默认值")
    .option("--file <path>", "附加本地文件；可重复指定", (value, previous?: string[]) => [...(previous ?? []), value])
    .action(async function (this: Command, message: string[], options: {
      dataDir?: string;
      envFile?: string;
      stdin?: boolean;
      json?: boolean;
      session?: boolean;
      model?: string;
      thinking?: string;
      file?: string[];
    }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const dataDir = resolveEffectiveDataDir(options.dataDir ?? globals.dataDir, process.env);
      await applyEffectiveEnvToProcess({ dataDir, envFile: options.envFile });
      const hasPipe = !stdin.isTTY;
      const shouldReadStdin = Boolean(options.stdin) || hasPipe;
      if (options.stdin && stdin.isTTY) throw new Error("--stdin 需要管道或重定向输入。");
      const piped = shouldReadStdin ? await readStdin() : "";
      const argument = message.join(" ").trim();
      const prompt = [piped, argument].filter(Boolean).join("\n\n");
      const attachments = await loadAttachments(options.file ?? []);
      if (!prompt && attachments.length === 0) throw new Error("缺少消息内容或附件。请提供参数、stdin 或 --file。");

      const service = new PiService({
        dataDir,
        sessionMode: options.session === false ? "memory" : "persistent",
      });
      const cli = new CliAdapter({ message: prompt, output: options.json ? "json" : "text", attachments });
      try {
        const user = await service.getLocalUser();
        for (const command of [
          options.model ? `/model ${options.model}` : undefined,
          options.thinking ? `/thinking ${options.thinking}` : undefined,
        ].filter((value): value is string => Boolean(value))) {
          const configured = await service.handleUserMessage(user, command);
          if (failed(configured)) throw new Error(configured.text);
        }
        const result = await cli.run((incoming, context) => service.handleChannelMessage(incoming, context));
        cli.render(result);
        if (failed(result)) process.exitCode = 1;
      } finally {
        await cli.shutdown();
        await service.shutdown();
      }
    });
}
