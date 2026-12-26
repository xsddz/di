/**
 * 公网 HTTPS 模型发现请求器（固定已校验 DNS IP，防止 TTL=0 DNS 重绑定 TOCTOU）。
 *
 * 兼容 Node.js 22/24 与 Bun 单文件二进制，不依赖任何第三方 HTTP 库：
 * - 先经 dns.lookup(..., { all: true, verbatim: true }) 校验全部解析结果均非私网/本机/保留地址；
 * - 再使用 node:https 传入自定义 lookup 固定到首个已校验公网 IP（保留原 hostname 的 TLS SNI 与 Host 头）；
 * - 严格拒绝 3xx 重定向、响应体大小上限与请求超时。
 */
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;

function parseIpv4(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => Number(part));
  return numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? numbers : undefined;
}

function isPrivateIpv4(parts: number[]): boolean {
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a! >= 224
  );
}

export function isPrivateIpAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    const parts = parseIpv4(ip);
    return parts ? isPrivateIpv4(parts) : true;
  }
  if (family === 6) {
    if (ip === "::" || ip === "::1") return true;
    const mappedV4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedV4) {
      const parts = parseIpv4(mappedV4[1]!);
      return parts ? isPrivateIpv4(parts) : true;
    }
    const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1]!, 16);
      const lo = Number.parseInt(mappedHex[2]!, 16);
      return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return (
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      /^fe[89ab]/.test(ip) ||
      ip.startsWith("ff")
    );
  }
  return true;
}

/** 跳过 pi 的 "$ENV_VAR" 或 "!command" 未解析凭据占位符，避免向远端外发原始占位字面量。 */
export function resolveLiteralDiscoveryKey(rawKey: string | undefined): string | undefined {
  const trimmed = rawKey?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("$") || trimmed.startsWith("!")) return undefined;
  return trimmed;
}

export async function pinnedPublicHttpsGetJson(
  urlString: string,
  headers: Record<string, string>,
  options: { timeoutMs?: number; nonHttpsMessage: string; privateIpMessage: string },
): Promise<unknown> {
  const parsed = new URL(urlString);
  if (parsed.protocol !== "https:") {
    throw new Error(options.nonHttpsMessage);
  }
  const lookupHost = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(lookupHost, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => isPrivateIpAddress(entry.address))) {
    throw new Error(options.privateIpMessage);
  }
  const pinned = addresses[0]!;
  const timeoutMs = options.timeoutMs ?? 10_000;

  return new Promise<unknown>((resolveJson, rejectJson) => {
    let settled = false;
    const finish = (err?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      if (err) rejectJson(err);
      else resolveJson(value);
    };

    const pinnedLookup: LookupFunction = (_hostname, lookupOpts, cb) => {
      if (lookupOpts && typeof lookupOpts === "object" && lookupOpts.all) {
        cb(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        cb(null, pinned.address, pinned.family);
      }
    };

    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: lookupHost,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        servername: isIP(lookupHost) ? undefined : lookupHost,
        headers: {
          Host: parsed.host,
          ...headers,
        },
        lookup: pinnedLookup,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(new Error(`自动发现拒绝 HTTP ${status} 重定向`));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish(new Error(`HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_DISCOVERY_RESPONSE_BYTES) {
            res.destroy();
            finish(new Error("模型列表响应超过 2 MiB 限制"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            finish(undefined, JSON.parse(Buffer.concat(chunks, total).toString("utf8")));
          } catch (error) {
            finish(new Error(`模型列表 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`));
          }
        });
        res.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("模型发现请求超时"));
    });
    req.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
    req.end();
  });
}
