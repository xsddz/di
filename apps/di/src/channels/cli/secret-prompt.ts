import { stdin, stdout } from "node:process";

/** 从交互式终端无回显读取秘密输入（如 API Key）。 */
export async function readSecretFromTty(
  header: string,
  maxLength = 1000,
  options: { allowEmpty?: boolean; inline?: boolean } = {},
): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("当前输入不是交互终端，不能安全读取认证秘密。请改用 --stdin 或 --from-env。");
  }
  stdout.write(options.inline ? header : `${header}\n> `);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = "";
      const limit = Math.min(Math.max(maxLength, 1), 4096);
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === "\u0003" || char === "\u001b") {
            cleanup();
            stdout.write("\n");
            reject(new Error("已取消输入。"));
            return;
          }
          if (char === "\r" || char === "\n") {
            cleanup();
            stdout.write("\n");
            if (!value.trim()) {
              if (options.allowEmpty) resolve("");
              else reject(new Error("输入内容不能为空。"));
            } else {
              resolve(value.trim());
            }
            return;
          }
          if (char === "\u007f" || char === "\b") {
            value = value.slice(0, -1);
            continue;
          }
          if (char >= " " && value.length < limit) value += char;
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
