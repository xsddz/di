import { randomUUID } from "node:crypto";
import { stderr, stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { readSecretFromTty } from "./secret-prompt.js";
import type {
  IncomingAttachment,
  IncomingMessage,
  OutgoingMessage,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformMessageHandler,
  RequestInputRequest,
  SecretInputRequest,
} from "@di/core";

export interface CliAdapterOptions {
  message: string;
  platformUserId?: string;
  displayName?: string;
  output?: "text" | "json";
  attachments?: IncomingAttachment[];
}

/**
 * Unix 风格进程内 CLI 渠道：一次运行提交一条标准消息，输出最终结果并退出。
 * 不实现 REPL、picker/confirmation 延续或终端流式 UI。
 */
export class CliAdapter implements PlatformAdapter {
  readonly platform = "local";
  readonly capabilities: PlatformCapabilities = {
    secretInput: true,
    requestInput: ["select", "text", "manual_code"],
    reply: false,
    update: false,
    richMessage: false,
    interactions: [],
    streaming: false,
    files: { receive: true, send: false },
    images: { receive: true, send: false },
  };

  constructor(private readonly options: CliAdapterOptions) {}

  createRequestContext(): import("@di/core").PlatformRequestContext {
    return {
      onProgress: async (progress) => {
        // CLI 仍只在 stdout 输出最终结果；这里只把认证 URL/device code 写到 stderr。
        if (progress.status?.label === "等待认证" && progress.text.trim()) {
          stderr.write(`${progress.text.trim()}\n`);
        }
      },
      requestSecret: (request) => this.readSecret(request),
      requestInput: (request) => this.readInput(request),
    };
  }

  async run(handler: PlatformMessageHandler): Promise<OutgoingMessage> {
    const base = {
      platform: this.platform,
      channelInstanceId: "cli",
      platformUserId: this.options.platformUserId ?? "local",
      displayName: this.options.displayName ?? "Local User",
      conversationScope: { kind: "direct" as const, id: `cli:${randomUUID()}` },
    };
    const incoming: IncomingMessage = this.options.attachments?.length
      ? { ...base, type: "attachment", text: this.options.message || undefined, attachments: this.options.attachments }
      : { ...base, type: "text", text: this.options.message };
    return handler(incoming, this.createRequestContext());
  }

  async initialize(handler: PlatformMessageHandler): Promise<void> {
    this.render(await this.run(handler));
  }

  async shutdown(): Promise<void> {}

  render(message: OutgoingMessage): void {
    if (this.options.output === "json") {
      stdout.write(`${JSON.stringify(message)}\n`);
      return;
    }
    stdout.write(`${message.fallbackText ?? message.text}\n`);
    if ((message.attachments?.length ?? 0) > 0) {
      stdout.write("当前 CLI 不写出附件；请直接使用用户工作区中的对应文件。\n");
    }
  }

  private clampedTimeoutMs(timeoutMs?: number): number {
    return Math.min(Math.max(timeoutMs ?? 600_000, 30_000), 600_000);
  }

  private async readInput(request: RequestInputRequest): Promise<string> {
    if (!stdin.isTTY || !stderr.isTTY) {
      throw new Error("当前 CLI 输入不是交互终端，不能继续需要选择或文本输入的认证流程。");
    }
    const timeoutMs = this.clampedTimeoutMs(request.timeoutMs);
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    timer.unref?.();
    // 交互提示统一写到 stderr，保证 stdout 仅输出最终结果或纯净 --json 负载
    stderr.write(`${request.title}\n${request.message}\n`);
    const readline = createInterface({ input: stdin, output: stderr });
    try {
      if (request.type === "select") {
        const options = request.options ?? [];
        if (options.length === 0) throw new Error("认证流程没有提供可选项。");
        for (const [index, option] of options.entries()) {
          stderr.write(`${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}\n`);
        }
        for (;;) {
          const answer = (await readline.question("> ", { signal: timeoutController.signal })).trim();
          const index = Number.parseInt(answer, 10);
          if (String(index) === answer && index >= 1 && index <= options.length) return options[index - 1]!.value;
          const direct = options.find((option) => option.value === answer);
          if (direct) return direct.value;
          stderr.write(`请输入 1-${options.length} 的序号。\n`);
        }
      }
      const value = (await readline.question(`${request.placeholder ?? "> "}: `, { signal: timeoutController.signal })).trim();
      if (!value) throw new Error("认证输入不能为空。");
      const maxLength = Math.min(Math.max(request.maxLength ?? 1000, 1), 1000);
      if (value.length > maxLength) throw new Error(`认证输入超过 ${maxLength} 字符限制。`);
      return value;
    } catch (error) {
      if (timedOut) {
        throw new Error("认证输入已超时，请重新发起认证。");
      }
      if (error instanceof Error && (error.name === "AbortError" || ("code" in error && error.code === "ERR_USE_AFTER_CLOSE"))) {
        throw new Error("已取消认证。");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      readline.close();
    }
  }

  private async readSecret(request: SecretInputRequest): Promise<string> {
    if (!stdin.isTTY || !stderr.isTTY || typeof stdin.setRawMode !== "function") {
      throw new Error("当前 CLI 输入不是交互终端，不能安全读取认证秘密。");
    }
    try {
      return await readSecretFromTty(`${request.title}\n${request.message}`, request.maxLength ?? 1000, {
        output: stderr,
        timeoutMs: this.clampedTimeoutMs(request.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.message === "已取消输入。") throw new Error("已取消认证。");
      if (error instanceof Error && error.message === "输入已超时。") throw new Error("认证输入已超时，请重新发起认证。");
      if (error instanceof Error && error.message === "输入内容不能为空。") throw new Error("认证信息不能为空。");
      throw error;
    }
  }
}
