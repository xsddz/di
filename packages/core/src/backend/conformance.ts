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

  const runtime = await backend.openUserRuntime({
    userId: "conformance-user",
    workspaceDir: "/conformance/workspace",
    agentDir: "/conformance/agent",
  });
  if (runtime.userId !== "conformance-user" || runtime.backendId !== backend.id) {
    throw new Error("openUserRuntime 未返回正确绑定的用户/runtime 身份");
  }
  const checks = ["identity", "capabilities", "user-runtime"];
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
  await backend.shutdown();
  checks.push("idempotent-shutdown");
  return { backendId: backend.id, checks };
}
