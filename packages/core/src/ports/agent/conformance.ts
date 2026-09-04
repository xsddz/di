import type { AgentBackend } from "./agent-backend.js";
import { BackendError } from "./backend-error.js";

export interface BackendConformanceResult {
  backendId: string;
  checks: string[];
}

/**
 * 不需要真实模型凭据的基础符合性检查。
 * 完整会话/认证/流式测试由具体 backend 的集成套件补充。
 */
export async function runBasicBackendConformance(backend: AgentBackend): Promise<BackendConformanceResult> {
  if (!backend.id.trim()) throw new Error("AgentBackend.id 不能为空");
  const caps = backend.capabilities;
  if (caps.sessions.export.some((format) => format !== "html" && format !== "jsonl")) {
    throw new Error("AgentBackend 声明了未知导出格式");
  }

  const input = {
    userId: "conformance-user",
    workspaceDir: "/conformance/workspace",
    agentDir: "/conformance/agent",
  };
  const runtime = await backend.openUserRuntime(input);
  if (runtime.userId !== input.userId || runtime.backendId !== backend.id) {
    throw new Error("openUserRuntime 未返回正确绑定的用户/runtime 身份");
  }
  const same = await backend.openUserRuntime(input);
  if (same !== runtime) throw new Error("同一用户没有复用稳定 runtime handle");
  const scoped = await backend.openUserRuntime({ ...input, conversationScope: { kind: "group", id: "scope-a" } });
  const sameScoped = await backend.openUserRuntime({ ...input, conversationScope: { kind: "group", id: "scope-a" } });
  const otherScope = await backend.openUserRuntime({ ...input, conversationScope: { kind: "group", id: "scope-b" } });
  if (scoped !== sameScoped || scoped === runtime || scoped === otherScope) {
    throw new Error("Conversation scope runtime 复用或隔离不符合协议");
  }
  const other = await backend.openUserRuntime({
    userId: "conformance-other-user",
    workspaceDir: "/conformance/other-workspace",
    agentDir: "/conformance/other-agent",
  });
  if (other.userId === runtime.userId) throw new Error("不同用户 runtime 未隔离");
  const checks = ["identity", "capabilities", "user-runtime", "same-user-runtime", "conversation-scope", "cross-user-runtime"];
  const unsupportedCandidate = !caps.conversation.compaction
    ? () => runtime.compact()
    : !caps.models.thinking
      ? () => runtime.getThinking()
      : undefined;
  if (unsupportedCandidate) {
    try {
      await unsupportedCandidate();
      throw new Error("Backend capability=false 时操作未返回 capability.unsupported");
    } catch (error) {
      if (!(error instanceof BackendError) || error.code !== "capability.unsupported") throw error;
      checks.push("unsupported-error");
    }
  }

  await runtime.dispose();
  await runtime.dispose();
  checks.push("idempotent-runtime-dispose");
  try {
    await runtime.compact();
    throw new Error("已释放 runtime 仍接受操作");
  } catch (error) {
    if (!(error instanceof BackendError) || error.code !== "runtime.invalidated") throw error;
    checks.push("invalidated-runtime-guard");
  }
  await backend.shutdown();
  try {
    await other.compact();
    throw new Error("Backend shutdown 后旧 runtime 仍接受操作");
  } catch (error) {
    if (!(error instanceof BackendError) || error.code !== "runtime.invalidated") throw error;
    checks.push("shutdown-invalidates-runtime");
  }
  await backend.shutdown();
  checks.push("idempotent-shutdown");
  return { backendId: backend.id, checks };
}
