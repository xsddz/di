#!/usr/bin/env node
/**
 * Unix 风格 CLI：每次进程执行一条对话/命令并退出，不依赖 daemon。
 * 交互式连续对话属于后续独立模式。
 */
import { stdin } from "node:process";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Command } from "commander";
import { PiService, type IncomingAttachment, type OutgoingMessage } from "@di/core";
import { CliAdapter } from "./cli-adapter.js";

const MAX_STDIN_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 30 * 1024 * 1024;

async function readStdin(): Promise<string> {
  stdin.setEncoding("utf8");
  let value = "";
  for await (const chunk of stdin) {
    value += chunk;
    if (Buffer.byteLength(value, "utf8") > MAX_STDIN_BYTES) {
      throw new Error("stdin 输入超过 10 MiB 限制。");
    }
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
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("附件总大小超过 30 MiB。 ");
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

const program = new Command();
program.name("di").description("多用户 AI 助手服务 CLI").version("0.1.0");

program
  .command("ask")
  .description("执行一次对话或 slash command，输出最终结果后退出")
  .argument("[message...]", "消息内容；省略时从 stdin 读取")
  .option("--stdin", "强制从 stdin 读取并追加到消息前")
  .option("--json", "将 OutgoingMessage 输出为单行 JSON")
  .option("--no-session", "使用内存 session，不读取或保存会话历史")
  .option("--model <provider/model>", "本次进程使用的模型，不修改默认模型")
  .option("--thinking <level>", "本次进程使用的思考等级，不修改默认值")
  .option("--file <path>", "附加本地文件；可重复指定", (value, previous: string[]) => [...previous, value], [])
  .action(async (message: string[], options: {
    stdin?: boolean;
    json?: boolean;
    session?: boolean;
    model?: string;
    thinking?: string;
    file?: string[];
  }) => {
    const hasPipe = !stdin.isTTY;
    const shouldReadStdin = Boolean(options.stdin) || hasPipe;
    if (options.stdin && stdin.isTTY) throw new Error("--stdin 需要管道或重定向输入。");
    const piped = shouldReadStdin ? await readStdin() : "";
    const argument = message.join(" ").trim();
    const prompt = [piped, argument].filter(Boolean).join("\n\n");
    const attachments = await loadAttachments(options.file ?? []);
    if (!prompt && attachments.length === 0) throw new Error("缺少消息内容或附件。请提供参数、stdin 或 --file。");

    const service = new PiService({ sessionMode: options.session === false ? "memory" : "persistent" });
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

program
  .command("admin")
  .description("管理命令（model/user/admin/runtime）")
  .argument("<args...>", "管理命令及参数")
  .action(async (args: string[]) => {
    const service = new PiService();
    try {
      console.log(await service.admin.execute(args.join(" ")));
    } finally {
      await service.shutdown();
    }
  });

program
  .command("user")
  .description("显示当前本地用户信息")
  .action(async () => {
    const service = new PiService();
    try {
      const user = await service.getLocalUser();
      await service.userSpace.ensureHome(user.userId);
      console.log(`用户：${user.displayName}（${user.userId}）`);
      console.log(`家目录：${service.userSpace.home(user.userId)}`);
      console.log(`工作区：${service.userSpace.workspace(user.userId)}`);
    } finally {
      await service.shutdown();
    }
  });

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
