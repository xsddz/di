import { stdin, stdout } from "node:process";
import type {
  IncomingAttachment,
  IncomingMessage,
  OutgoingMessage,
  PlatformAdapter,
  PlatformCapabilities,
  PlatformMessageHandler,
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
    requestInput: [],
    reply: false,
    update: false,
    richMessage: false,
    interactions: [],
    streaming: false,
    files: { receive: true, send: false },
    images: { receive: true, send: false },
  };

  constructor(private readonly options: CliAdapterOptions) {}

  async run(handler: PlatformMessageHandler): Promise<OutgoingMessage> {
    const base = {
      platform: this.platform,
      platformUserId: this.options.platformUserId ?? "local",
      displayName: this.options.displayName ?? "Local User",
    };
    const incoming: IncomingMessage = this.options.attachments?.length
      ? { ...base, type: "attachment", text: this.options.message || undefined, attachments: this.options.attachments }
      : { ...base, type: "text", text: this.options.message };
    return handler(incoming, {
      requestSecret: (request) => this.readSecret(request),
    });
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

  private async readSecret(request: SecretInputRequest): Promise<string> {
    if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
      throw new Error("当前 CLI 输入不是交互终端，不能安全读取认证秘密。");
    }
    stdout.write(`${request.title}\n${request.message}\n> `);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    try {
      return await new Promise<string>((resolve, reject) => {
        let value = "";
        const maxLength = Math.min(Math.max(request.maxLength ?? 1000, 1), 1000);
        const onData = (chunk: string) => {
          for (const char of chunk) {
            if (char === "\u0003" || char === "\u001b") {
              cleanup();
              stdout.write("\n");
              reject(new Error("已取消认证。"));
              return;
            }
            if (char === "\r" || char === "\n") {
              cleanup();
              stdout.write("\n");
              if (!value) reject(new Error("认证信息不能为空。"));
              else resolve(value);
              return;
            }
            if (char === "\u007f" || char === "\b") {
              value = value.slice(0, -1);
              continue;
            }
            if (char >= " " && value.length < maxLength) value += char;
          }
        };
        const cleanup = () => stdin.off("data", onData);
        stdin.on("data", onData);
      });
    } finally {
      stdin.setRawMode(false);
      stdin.pause();
    }
  }
}
