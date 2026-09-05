export type BackendErrorCode =
  | "backend.unavailable"
  | "backend.request_rejected"
  | "runtime.invalidated"
  | "session.not_found"
  | "session.incompatible"
  | "model.not_found"
  | "model.out_of_scope"
  | "auth.required"
  | "auth.cancelled"
  | "operation.busy"
  | "operation.aborted"
  | "resource.command_not_found"
  | "capability.unsupported"
  | "backend.unknown";

export class BackendError extends Error {
  constructor(
    readonly code: BackendErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "BackendError";
  }
}

export function backendError(code: BackendErrorCode, message: string, cause?: unknown): BackendError {
  return new BackendError(code, message, cause === undefined ? undefined : { cause });
}
