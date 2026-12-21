/**
 * 控制面 (di daemon) 与降权子进程 (di _worker) 之间的强类型 NDJSON RPC 协议。
 *
 * 约定：
 * - 单向请求/响应：kind = "req" | "res"
 * - 服务端流式事件：kind = "event"（用于 chat/shell 进度与 auth notify）
 * - 双向交互回调：kind = "callback_req" | "callback_res"（用于 login 时的交互式 prompt）
 * - stdout 专用于 NDJSON 帧；所有非协议日志统一重定向到 stderr。
 */
import { StringDecoder } from "node:string_decoder";
import { BackendError, type BackendErrorCode } from "../../../ports/agent/backend-error.js";

export interface SerializedError {
  message: string;
  backendCode?: BackendErrorCode;
}

export type WorkerWireMessage =
  | { kind: "req"; id: string; method: string; params?: unknown }
  | { kind: "res"; id: string; ok: true; result?: unknown }
  | { kind: "res"; id: string; ok: false; error: SerializedError }
  | { kind: "event"; requestId: string; event: string; payload?: unknown }
  | { kind: "callback_req"; id: string; requestId: string; callback: string; payload?: unknown }
  | { kind: "callback_res"; id: string; ok: true; result?: unknown }
  | { kind: "callback_res"; id: string; ok: false; error: SerializedError };

export function serializeError(error: unknown): SerializedError {
  if (error instanceof BackendError) {
    return { message: error.message, backendCode: error.code };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
  };
}

export function deserializeError(error: SerializedError): Error {
  if (error.backendCode) {
    return new BackendError(error.backendCode, error.message);
  }
  return new Error(error.message);
}

/**
 * 增量按行解析 NDJSON 流：
 * - 使用 StringDecoder("utf8") 正确拼接跨 Buffer 块拆分的中文/Emoji 多字节 UTF-8 序列；
 * - 对每一行严格执行 maxLineBytes 字节上限；超长行进入丢弃模式直至下一个换行符，保持帧同步。
 */
export function createNdjsonParser(
  onMessage: (message: WorkerWireMessage) => void,
  onError: (error: Error) => void,
  maxLineBytes = 64 * 1024 * 1024,
): (chunk: Buffer | string) => void {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let lineBytes = 0;
  let droppingOversizeLine = false;

  const flushLine = () => {
    const raw = parts.join("");
    parts = [];
    lineBytes = 0;
    const line = raw.trim();
    if (!line) return;
    try {
      const parsed = JSON.parse(line) as WorkerWireMessage;
      onMessage(parsed);
    } catch (error) {
      onError(new Error(`NDJSON 消息解析失败: ${error instanceof Error ? error.message : String(error)}`));
    }
  };

  return (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let offset = 0;
    while (offset < text.length) {
      const newlineIndex = text.indexOf("\n", offset);
      const segmentEnd = newlineIndex === -1 ? text.length : newlineIndex;
      if (droppingOversizeLine) {
        if (newlineIndex !== -1) {
          droppingOversizeLine = false;
          offset = newlineIndex + 1;
          continue;
        }
        return;
      }

      const segment = text.slice(offset, segmentEnd);
      const segBytes = Buffer.byteLength(segment, "utf8");
      if (lineBytes + segBytes > maxLineBytes) {
        parts = [];
        lineBytes = 0;
        onError(new Error(`NDJSON 单行消息超过 ${maxLineBytes} 字节限制。`));
        if (newlineIndex === -1) {
          droppingOversizeLine = true;
          return;
        }
        offset = newlineIndex + 1;
        continue;
      }

      if (segment.length > 0) {
        parts.push(segment);
        lineBytes += segBytes;
      }
      if (newlineIndex === -1) return;
      flushLine();
      offset = newlineIndex + 1;
    }
  };
}
