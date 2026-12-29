/**
 * 浏览器网络与导航安全边界：
 * - 严格校验 URL 协议（仅允许 http / https，硬拦截 file://、javascript:、chrome://、data: 等）；
 * - 当 allowPrivateNetwork === false 时，解析 DNS 并拦截回环、内网私网段、链路本地与云 Metadata 地址；
 * - 为同一用户的隔离工作区本地预览源（http://127.0.0.1:<port>/<token>/）提供精确白名单放行。
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function extractMappedIpv4FromIpv6(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  if (!lower.startsWith("::ffff:")) return undefined;
  const tail = lower.slice("::ffff:".length);
  if (isIP(tail) === 4) return tail;
  const hexParts = tail.split(":");
  if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]!) && /^[0-9a-f]{1,4}$/.test(hexParts[1]!)) {
    const hi = parseInt(hexParts[0]!, 16);
    const lo = parseInt(hexParts[1]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return undefined;
}

/** 判断 IP 地址是否属于回环、私网、链路本地、CGNAT 或未指定保留地址。 */
export function isPrivateIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (kind === 6) {
    const mappedV4 = extractMappedIpv4FromIpv6(ip);
    if (mappedV4) return isPrivateIpAddress(mappedV4);
    if (ip === "::" || ip === "::1") return true;
    const firstHextet = ip.split(":")[0] || "0";
    const first = parseInt(firstHextet, 16);
    if (Number.isNaN(first)) return true;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export interface AllowedPreviewPrefix {
  origin: string;
  pathPrefix: string;
}

export function isAllowedWorkspacePreviewUrl(url: URL, allowed?: AllowedPreviewPrefix): boolean {
  if (!allowed) return false;
  if (url.origin !== allowed.origin) return false;
  return url.pathname === allowed.pathPrefix || url.pathname.startsWith(`${allowed.pathPrefix}/`);
}

export interface NetworkPolicyOptions {
  allowPrivateNetwork: boolean;
  allowedPreview?: AllowedPreviewPrefix;
  /** 允许非主文档子资源使用的安全内联协议（如 data: / blob:）。 */
  isDocumentNavigation: boolean;
}

/** 校验目标 URL 是否符合协议与私网访问策略；不合法时抛出明确错误。 */
export async function assertBrowserUrlAllowed(rawUrl: string, options: NetworkPolicyOptions): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 URL：${rawUrl}`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "about:" && parsed.href === "about:blank") {
    return parsed;
  }
  if (!options.isDocumentNavigation && (protocol === "data:" || protocol === "blob:")) {
    return parsed;
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(
      `安全拒绝：浏览器不允许访问 ${protocol} 协议。如需预览工作区内的本地 HTML 文件，请直接传工作区相对路径（例如 demo.html 或 dist/index.html）。`,
    );
  }

  if (isAllowedWorkspacePreviewUrl(parsed, options.allowedPreview)) {
    return parsed;
  }

  if (options.allowPrivateNetwork) {
    return parsed;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    throw new Error(`无效的目标主机名：${rawUrl}`);
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "metadata.google.internal") {
    throw new Error(`安全拒绝：已禁用私网与本机地址访问（${hostname}）。如需测试本机服务，请在 service.json 中设置 browser.allowPrivateNetwork = true。`);
  }

  if (isIP(hostname) !== 0) {
    if (isPrivateIpAddress(hostname)) {
      throw new Error(`安全拒绝：目标地址属于私网或保留网段（${hostname}）。如需访问，请在 service.json 中设置 browser.allowPrivateNetwork = true。`);
    }
    return parsed;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`域名解析失败（${hostname}）：${error instanceof Error ? error.message : String(error)}`);
  }
  if (addresses.length === 0) {
    throw new Error(`域名未解析出有效地址：${hostname}`);
  }
  for (const record of addresses) {
    if (isPrivateIpAddress(record.address)) {
      throw new Error(
        `安全拒绝：域名 ${hostname} 解析到了私网或保留地址（${record.address}）。如需访问内网，请在 service.json 中设置 browser.allowPrivateNetwork = true。`,
      );
    }
  }
  return parsed;
}
