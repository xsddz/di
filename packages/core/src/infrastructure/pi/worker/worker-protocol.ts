/**
 * 控制面 (di daemon) 与降权子进程 (di _worker) 之间的强类型 NDJSON RPC 协议。
 *
 * 约定：
 * - 单向请求/响应：kind = "req" | "res"
 * - 服务端流式事件：kind = "event"（用于 chat/shell 进度与 auth notify）
 * - 双向交互回调：kind = "callback_req" | "callback_res"（用于 login 时的交互式 prompt）
 * - stdout 专用于 NDJSON 帧；所有非协议日志统一重定向到 stderr。
 */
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
 * 增量按行解析 NDJSON 流（容忍单块多行与跨块拆分，默认单行上限 64 MiB 以承载 20 MiB 附件 base64）。
 */
export function createNdjsonParser(
  onMessage: (message: WorkerWireMessage) => void,
  onError: (error: Error) => void,
  maxLineBytes = 64 * 1024 * 1024,
): (chunk: Buffer | string) => void {
  let buffer = "";
  return (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(buffer, "utf8") > maxLineBytes && !buffer.includes("\n")) {
      buffer = "";
      onError(new Error(`NDJSON 单行消息超过 ${maxLineBytes} 字节限制。`));
      return;
    }
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as WorkerWireMessage;
          onMessage(parsed);
        } catch (error) {
          onError(new Error(`NDJSON 消息解析失败: ${error instanceof Error ? error.message : String(error)}`));
        }
      }
      newlineIndex = buffer.indexOf("\n");
    }
  };
}
