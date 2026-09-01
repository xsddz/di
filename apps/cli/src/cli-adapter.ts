import { stdin, stdout } from "node:process";
import type {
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
}

/**
 * 内置进程内 CLI 渠道：单次 initialize 提交一条标准消息并输出结果。
 * 保留历史 platform="local"，避免既有本地用户被拆成新身份。
 */
export class CliAdapter implements PlatformAdapter {
  readonly platform = "local";
  readonly capabilities: PlatformCapabilities = {
    secretInput: true,
    reply: false,
    update: false,
    richMessage: false,
    interactions: [],
    streaming: false,
    files: { receive: false, send: false },
    images: { receive: false, send: false },
  };

  constructor(private readonly options: CliAdapterOptions) {}

  async initialize(handler: PlatformMessageHandler): Promise<void> {
    const incoming: IncomingMessage = {
      type: "text",
      platform: this.platform,
      platformUserId: this.options.platformUserId ?? "local",
      displayName: this.options.displayName ?? "Local User",
      text: this.options.message,
    };
    const result = await handler(incoming, {
      requestSecret: (request) => this.readSecret(request),
    });
    this.render(result);
  }

  async shutdown(): Promise<void> {}

  private render(message: OutgoingMessage): void {
    stdout.write(`${message.fallbackText ?? message.text}\n`);
    if ((message.attachments?.length ?? 0) > 0) {
      stdout.write("当前 CLI 渠道不自动写出附件；请在工作区中使用对应文件。\n");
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
