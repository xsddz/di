import { stdin, stdout } from "node:process";

/** 从交互式终端无回显读取秘密输入（如 API Key）。 */
export async function readSecretFromTty(
  header: string,
  maxLength = 1000,
  options: { allowEmpty?: boolean; inline?: boolean; output?: NodeJS.WriteStream } = {},
): Promise<string> {
  const out = options.output ?? stdout;
  if (!stdin.isTTY || !out.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("当前输入不是交互终端，不能安全读取认证秘密。请改用 --stdin 或 --from-env。");
  }
  out.write(options.inline ? header : `${header}\n> `);
  let rawEnabled = false;
  try {
    stdin.setRawMode(true);
    rawEnabled = true;
    stdin.resume();
    stdin.setEncoding("utf8");
    return await new Promise<string>((resolve, reject) => {
      const chars: string[] = [];
      const limit = Math.min(Math.max(maxLength, 1), 4096);
      let settled = false;

      const finish = (err?: Error, value?: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        out.write("\n");
        if (err) reject(err);
        else resolve(value!);
      };

      const onData = (chunk: string) => {
        // 剥离终端 Bracketed Paste 包装符，避免粘贴时触发 ESC 误取消
        const cleaned = chunk.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
        if (cleaned === "\u001b") {
          finish(new Error("已取消输入。"));
          return;
        }
        // 忽略方向键 / 功能键等 CSI / SS3 逃逸序列，不误判为取消
        if (cleaned.startsWith("\x1b[") || cleaned.startsWith("\x1bO")) {
          return;
        }
        for (const char of cleaned) {
          if (char === "\u0003") {
            finish(new Error("已取消输入。"));
            return;
          }
          if (char === "\r" || char === "\n") {
            const trimmed = chars.join("").trim();
            if (!trimmed) {
              if (options.allowEmpty) finish(undefined, "");
              else finish(new Error("输入内容不能为空。"));
            } else {
              finish(undefined, trimmed);
            }
            return;
          }
          if (char === "\u007f" || char === "\b") {
            chars.pop();
            continue;
          }
          if (char === "\u001b") continue;
          if (char >= " ") {
            if (chars.length >= limit) {
              finish(new Error(`输入内容超过 ${limit} 字符限制。`));
              return;
            }
            chars.push(char);
          }
        }
      };

      const onEnd = () => finish(new Error("已取消输入。"));
      const onError = (error: Error) => finish(error);
      const onSignal = () => finish(new Error("已取消输入。"));

      const cleanup = () => {
        stdin.off("data", onData);
        stdin.off("end", onEnd);
        stdin.off("close", onEnd);
        stdin.off("error", onError);
        process.off("SIGTERM", onSignal);
      };
      stdin.on("data", onData);
      stdin.once("end", onEnd);
      stdin.once("close", onEnd);
      stdin.once("error", onError);
      process.once("SIGTERM", onSignal);
    });
  } finally {
    if (rawEnabled) {
      try { stdin.setRawMode(false); } catch { /* ignore */ }
    }
    stdin.pause();
  }
}

/** 从管道/重定向 stdin 读取单行秘密（不回显、限制长度）。 */
export async function readSecretFromStdin(maxLength = 4096): Promise<string> {
  if (stdin.isTTY) {
    throw new Error("--stdin 需要管道或重定向输入，例如 printf '%s' \"$API_KEY\" | di admin auth set <provider> --stdin。");
  }
  stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > maxLength) {
      throw new Error(`秘密输入超过 ${maxLength} 字节限制。`);
    }
  }
  const line = raw.split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  if (!line) throw new Error("stdin 未提供有效内容。");
  return line;
}
