export interface ActiveRuntimeInfo {
  userId: string;
  conversationScope?: { kind: "direct" | "group" | "thread"; key: string };
  activeOperation?: "chat" | "compact" | "shell" | "tree_summary" | "login";
  queued: boolean;
  queuedRequests: number;
  cached: boolean;
  lastAccess?: number;
}

export interface RuntimeAbortInfo {
  userId: string;
  aborted: boolean;
  clearedQueuedRequests: boolean;
}

/** 运维控制面；由 Backend 实现，但不暴露具体引擎 runtime 类型。 */
export interface RuntimeAdministration {
  listActiveRuntimes(): Promise<ActiveRuntimeInfo[]>;
  abortUser(userId: string): Promise<RuntimeAbortInfo>;
  invalidateUser(userId: string): Promise<boolean>;
}
