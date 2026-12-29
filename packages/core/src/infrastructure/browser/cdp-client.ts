/**
 * 纯 TypeScript 零依赖 CDP（Chrome DevTools Protocol）客户端：
 * - 基于 Node.js / Bun 原生 node:http + node:https + node:crypto 实现精简 RFC 6455 WebSocket；
 * - 支持 ws:// / wss://、自定义 Authorization 鉴权头、大帧（截图 base64）、分片续帧与 Ping/Pong；
 * - 完全兼容 Node 24 与 Bun 单文件编译，零第三方包依赖。
 */
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_MESSAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CDP_CALL_TIMEOUT_MS = 30_000;

interface RawWebSocketConnection {
  sendText(text: string): void;
  close(): void;
  onMessage(handler: (text: string) => void): void;
  onClose(handler: (reason?: Error) => void): void;
}

function buildMaskedFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f); // FIN=1
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i += 1) {
    frame[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

function connectRawWebSocket(
  wsUrl: string,
  options: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<RawWebSocketConnection> {
  const parsed = new URL(wsUrl);
  const isSecure = parsed.protocol === "wss:";
  if (!isSecure && parsed.protocol !== "ws:") {
    return Promise.reject(new Error(`CDP WebSocket 协议不受支持：${parsed.protocol}`));
  }

  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return new Promise<RawWebSocketConnection>((resolvePromise, rejectPromise) => {
    let settled = false;
    const reqFn = isSecure ? httpsRequest : httpRequest;
    const port = parsed.port ? Number(parsed.port) : (isSecure ? 443 : 80);
    const req = reqFn({
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        Host: parsed.host,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": wsKey,
        "Sec-WebSocket-Version": "13",
        ...(options.headers ?? {}),
      },
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      rejectPromise(new Error(`连接 CDP WebSocket 超时（${timeoutMs}ms）：${parsed.origin}${parsed.pathname}`));
    }, timeoutMs);
    timer.unref?.();

    const failConnect = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    };

    req.once("error", (err) => failConnect(new Error(`连接 CDP 失败：${err.message}`)));
    req.once("response", (res: IncomingMessage) => {
      res.resume();
      failConnect(new Error(`CDP WebSocket 握手被拒绝（HTTP ${res.statusCode ?? "unknown"}）`));
    });

    req.once("upgrade", (res: IncomingMessage, socket: Socket, head: Buffer) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const accept = res.headers["sec-websocket-accept"];
      if (accept !== expectedAccept) {
        socket.destroy();
        failConnect(new Error("CDP WebSocket 握手校验失败（Sec-WebSocket-Accept 不匹配）。"));
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay(true);

      let closed = false;
      let messageHandler: ((text: string) => void) | undefined;
      let closeHandler: ((reason?: Error) => void) | undefined;
      let rxBuf: Buffer = Buffer.alloc(0);
      let fragmentedOpcode = 0;
      let fragmentedChunks: Buffer[] = [];
      let fragmentedBytes = 0;

      const emitClose = (reason?: Error) => {
        if (closed) return;
        closed = true;
        closeHandler?.(reason);
      };

      const parseFrames = () => {
        while (rxBuf.length >= 2) {
          const byte0 = rxBuf[0]!;
          const byte1 = rxBuf[1]!;
          const fin = (byte0 & 0x80) !== 0;
          const opcode = byte0 & 0x0f;
          const masked = (byte1 & 0x80) !== 0;
          let payloadLen = byte1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (rxBuf.length < offset + 2) return;
            payloadLen = rxBuf.readUInt16BE(offset);
            offset += 2;
          } else if (payloadLen === 127) {
            if (rxBuf.length < offset + 8) return;
            const bigLen = rxBuf.readBigUInt64BE(offset);
            if (bigLen > BigInt(MAX_WS_MESSAGE_BYTES)) {
              socket.destroy();
              emitClose(new Error(`CDP 单帧消息超过 ${MAX_WS_MESSAGE_BYTES} 字节上限。`));
              return;
            }
            payloadLen = Number(bigLen);
            offset += 8;
          }

          if (payloadLen > MAX_WS_MESSAGE_BYTES) {
            socket.destroy();
            emitClose(new Error(`CDP 单帧消息超过 ${MAX_WS_MESSAGE_BYTES} 字节上限。`));
            return;
          }

          const maskLen = masked ? 4 : 0;
          if (rxBuf.length < offset + maskLen + payloadLen) return;

          let payload = rxBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
          if (masked) {
            const maskKey = rxBuf.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i += 1) {
              unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
            }
            payload = unmasked;
          } else {
            payload = Buffer.from(payload);
          }

          rxBuf = rxBuf.subarray(offset + maskLen + payloadLen);

          // Control frames (ping / pong / close)
          if (opcode === 0x08) {
            try {
              if (!socket.destroyed) socket.write(buildMaskedFrame(0x08, Buffer.alloc(0)));
            } catch { /* ignore */ }
            socket.end();
            emitClose();
            return;
          }
          if (opcode === 0x09) {
            // Ping -> Pong
            try {
              if (!socket.destroyed) socket.write(buildMaskedFrame(0x0a, payload));
            } catch { /* ignore */ }
            continue;
          }
          if (opcode === 0x0a) {
            continue;
          }

          if (opcode === 0x01 || opcode === 0x02) {
            if (fin) {
              if (opcode === 0x01) {
                messageHandler?.(payload.toString("utf8"));
              }
            } else {
              fragmentedOpcode = opcode;
              fragmentedChunks = [payload];
              fragmentedBytes = payload.length;
            }
          } else if (opcode === 0x00 && fragmentedOpcode !== 0) {
            fragmentedBytes += payload.length;
            if (fragmentedBytes > MAX_WS_MESSAGE_BYTES) {
              socket.destroy();
              emitClose(new Error(`CDP 分片消息总大小超过 ${MAX_WS_MESSAGE_BYTES} 字节上限。`));
              return;
            }
            fragmentedChunks.push(payload);
            if (fin) {
              const combined = Buffer.concat(fragmentedChunks, fragmentedBytes);
              const doneOpcode = fragmentedOpcode;
              fragmentedOpcode = 0;
              fragmentedChunks = [];
              fragmentedBytes = 0;
              if (doneOpcode === 0x01) {
                messageHandler?.(combined.toString("utf8"));
              }
            }
          }
        }
      };

      socket.on("data", (chunk: Buffer) => {
        rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
        parseFrames();
      });
      socket.on("error", (err) => emitClose(err));
      socket.on("close", () => emitClose());

      const connection: RawWebSocketConnection = {
        sendText(text: string) {
          if (closed || socket.destroyed) {
            throw new Error("CDP WebSocket 连接已关闭。");
          }
          socket.write(buildMaskedFrame(0x01, Buffer.from(text, "utf8")));
        },
        close() {
          if (closed) return;
          closed = true;
          try {
            if (!socket.destroyed) socket.write(buildMaskedFrame(0x08, Buffer.alloc(0)));
          } catch { /* ignore */ }
          socket.destroy();
        },
        onMessage(handler) {
          messageHandler = handler;
          if (head.length > 0) {
            const initial = head;
            head = Buffer.alloc(0);
            rxBuf = rxBuf.length === 0 ? initial : Buffer.concat([rxBuf, initial]);
            parseFrames();
          }
        },
        onClose(handler) {
          closeHandler = handler;
        },
      };

      resolvePromise(connection);
    });

    req.end();
  });
}

/** 将用户配置的 cdpUrl（ws://、wss://、http:// 或 https://）解析为可连接的浏览器 WebSocket 地址。 */
export async function resolveCdpWebSocketUrl(
  cdpUrl: string,
  options: { authToken?: string; timeoutMs?: number } = {},
): Promise<{ wsUrl: string; browserVersion?: string }> {
  const parsed = new URL(cdpUrl.trim());
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "ws:" || protocol === "wss:") {
    return { wsUrl: parsed.toString() };
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(`无效的 CDP 端点协议：${parsed.protocol}（仅支持 ws://、wss://、http:// 或 https://）`);
  }

  const versionUrl = new URL(parsed.toString());
  const trimmedPath = versionUrl.pathname.replace(/\/+$/, "");
  versionUrl.pathname = trimmedPath.endsWith("/json/version") ? trimmedPath : `${trimmedPath}/json/version`;

  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.authToken) {
    headers.Authorization = `Bearer ${options.authToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(versionUrl, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`查询远端 CDP /json/version 失败（HTTP ${response.status}）`);
    }
    const payload = (await response.json()) as {
      webSocketDebuggerUrl?: unknown;
      Browser?: unknown;
    };
    if (typeof payload.webSocketDebuggerUrl !== "string" || !payload.webSocketDebuggerUrl.trim()) {
      throw new Error("远端 CDP /json/version 响应缺少 webSocketDebuggerUrl 字段。");
    }
    const wsParsed = new URL(payload.webSocketDebuggerUrl);
    // 远端容器/反代常返回 ws://127.0.0.1 或 ws://0.0.0.0，将其 host/protocol 对齐到实际接入地址
    if (
      (wsParsed.hostname === "127.0.0.1" || wsParsed.hostname === "0.0.0.0" || wsParsed.hostname === "localhost") &&
      parsed.hostname !== wsParsed.hostname
    ) {
      wsParsed.protocol = protocol === "https:" ? "wss:" : "ws:";
      wsParsed.hostname = parsed.hostname;
      if (parsed.port) wsParsed.port = parsed.port;
      else if (protocol === "https:") wsParsed.port = "";
    }
    return {
      wsUrl: wsParsed.toString(),
      ...(typeof payload.Browser === "string" ? { browserVersion: payload.Browser } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

export class CdpClient {
  private seq = 0;
  private closed = false;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  private readonly closeListeners = new Set<() => void>();

  private constructor(private readonly conn: RawWebSocketConnection) {
    conn.onMessage((raw) => this.handleMessage(raw));
    conn.onClose((reason) => this.handleClosed(reason));
  }

  static async connect(
    wsUrl: string,
    options: { authToken?: string; timeoutMs?: number } = {},
  ): Promise<CdpClient> {
    const headers: Record<string, string> = {};
    if (options.authToken) {
      headers.Authorization = `Bearer ${options.authToken}`;
    }
    const conn = await connectRawWebSocket(wsUrl, {
      headers,
      timeoutMs: options.timeoutMs,
    });
    return new CdpClient(conn);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  on(event: string, listener: CdpEventListener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  waitForEvent(
    event: string,
    predicate: (params: Record<string, unknown>, sessionId?: string) => boolean,
    timeoutMs = DEFAULT_CDP_CALL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error("CDP 连接已关闭。"));
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        offEvent();
        offClose();
        rejectPromise(new Error(`等待浏览器事件 ${event} 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      timer.unref?.();

      const offEvent = this.on(event, (params, sessionId) => {
        if (!predicate(params, sessionId)) return;
        clearTimeout(timer);
        offEvent();
        offClose();
        resolvePromise(params);
      });

      const offClose = this.onClose(() => {
        clearTimeout(timer);
        offEvent();
        offClose();
        rejectPromise(new Error(`等待事件 ${event} 期间浏览器连接已断开。`));
      });
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = DEFAULT_CDP_CALL_TIMEOUT_MS,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP 连接已关闭，无法调用 ${method}。`));
    }
    const id = ++this.seq;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId !== undefined) payload.sessionId = sessionId;

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP 调用 ${method} 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolvePromise as (value: unknown) => void,
        reject: rejectPromise,
        timer,
      });

      try {
        this.conn.sendText(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.conn.close();
    this.handleClosed();
  }

  private handleMessage(raw: string): void {
    let msg: {
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`CDP ${msg.error.message ?? "调用失败"}${msg.error.code !== undefined ? ` (${msg.error.code})` : ""}`));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === "string") {
      const set = this.listeners.get(msg.method);
      if (!set || set.size === 0) return;
      const params = msg.params ?? {};
      for (const listener of [...set]) {
        try {
          listener(params, msg.sessionId);
        } catch {
          // 单个事件监听器异常不影响其他监听器
        }
      }
    }
  }

  private handleClosed(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const err = reason ?? new Error("浏览器 CDP 连接已关闭。");
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear();
    this.listeners.clear();
  }
}
