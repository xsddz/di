import type { AgentBackend, OpenUserRuntimeInput } from "./agent-backend.js";
import { BackendError } from "./backend-error.js";

export interface BackendConformanceResult {
  backendId: string;
  checks: string[];
}

export interface CoreBackendConformanceFixture {
  backend: AgentBackend;
  input: OpenUserRuntimeInput;
  alternateScope: OpenUserRuntimeInput;
  model: { provider: string; primary: string; alternate: string };
  /** 按调用顺序为底层 Provider 准备回复。 */
  prepareReplies(replies: readonly string[]): void | Promise<void>;
  /** 准备一个会在首个完整快照后继续等待的慢回复。 */
  prepareSlowReply(reply: string): void | Promise<void>;
}

/**
 * 生产 Backend 的核心行为符合性检查。Fixture 提供可控 Provider，套件不依赖具体 SDK。
 * 仅检查 capability=true 的公共最小能力，不要求所有 Backend 复制 pi 专属能力。
 */
export async function runCoreBackendConformance(fixture: CoreBackendConformanceFixture): Promise<BackendConformanceResult> {
  const { backend, input, alternateScope, model } = fixture;
  const checks: string[] = [];
  if (!backend.capabilities.conversation.streaming || !backend.capabilities.conversation.abort) {
    throw new Error("生产 Backend 必须支持流式对话和 abort");
  }
  if (!backend.capabilities.sessions.persistent || !backend.capabilities.sessions.newSession ||
      !backend.capabilities.sessions.resume || !backend.capabilities.sessions.naming ||
      !backend.capabilities.sessions.statistics) {
    throw new Error("生产 Backend 必须支持核心持久 Session 生命周期");
  }
  if (!backend.capabilities.models.selection) throw new Error("生产 Backend 必须支持模型选择");

  await fixture.prepareReplies(["first reply"]);
  const runtime = await backend.openUserRuntime(input);
  const snapshots: string[] = [];
  const reply = await runtime.chat("first prompt", async (snapshot) => { snapshots.push(snapshot); });
  if (reply.text !== "first reply" || reply.aborted || !reply.generatedAssistant) {
    throw new Error("Backend 对话结果不符合协议");
  }
  if (snapshots.length === 0 || snapshots.at(-1) !== reply.text) {
    throw new Error("Backend 流式快照未以完整最终正文结束");
  }
  checks.push("streaming-chat");

  await fixture.prepareSlowReply("slow reply");
  const abortSnapshots: string[] = [];
  const running = runtime.chat("abort prompt", async (snapshot) => { abortSnapshots.push(snapshot); });
  const startedAt = Date.now();
  while (abortSnapshots.length === 0) {
    if (Date.now() - startedAt > 2_000) throw new Error("Backend 慢流式回复未开始");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const queued = runtime.listModels().then(
    () => ({ code: "resolved" }),
    (error: unknown) => ({ code: error instanceof BackendError ? error.code : "unexpected", error }),
  );
  // 让排队调用进入 Backend 队列，再执行绕过队列的 abort。
  await new Promise((resolve) => setTimeout(resolve, 10));
  const abort = await runtime.abort();
  if (!abort.aborted || !abort.clearedQueuedRequests) throw new Error("Backend abort 未中止活动请求并清理队列");
  const aborted = await running;
  if (!aborted.aborted) throw new Error("Backend 流式结果未标记 aborted");
  const queuedResult = await queued;
  if (queuedResult.code !== "operation.aborted") {
    if ("error" in queuedResult) throw queuedResult.error;
    throw new Error("Backend abort 后旧排队请求仍执行");
  }
  checks.push("streaming-abort-and-queue-cancel");

  // abort 可能按 Backend 语义保留用户消息和部分助手文本；新建干净 Session 后验证持久生命周期。
  await runtime.resetSession();
  await fixture.prepareReplies(["session reply"]);
  const sessionReply = await runtime.chat("session prompt");
  if (sessionReply.text !== "session reply") throw new Error("Backend Session 验证回复异常");
  const first = await runtime.getSessionStats();
  if (first.userMessages !== 1 || first.assistantMessages !== 1 || !first.sessionId) {
    throw new Error("Backend Session 统计不符合协议");
  }
  await runtime.setSessionName("conformance session");
  if (await runtime.getSessionName() !== "conformance session") throw new Error("Backend Session 命名未持久生效");
  await runtime.resetSession();
  if ((await runtime.getSessionStats()).sessionId === first.sessionId) throw new Error("Backend 新会话未替换活动 Session");
  const listed = await runtime.listSessions();
  if (!listed.some((session) => session.id === first.sessionId && session.name === "conformance session")) {
    throw new Error("Backend 历史 Session 列表缺少已保存会话");
  }
  if ((await runtime.resumeSession(first.sessionId)).id !== first.sessionId) throw new Error("Backend 无法恢复历史 Session");
  checks.push("persistent-session-lifecycle");

  const models = await runtime.listModels();
  if (!models.some((item) => item.provider === model.provider && item.id === model.alternate)) {
    throw new Error("Backend 模型列表缺少备选模型");
  }
  const switched = await runtime.switchModel(model.provider, model.alternate);
  if (switched.id !== model.alternate || !switched.current) throw new Error("Backend 模型切换不符合协议");
  checks.push("model-selection");

  await fixture.prepareReplies(["scope reply"]);
  const scoped = await backend.openUserRuntime(alternateScope);
  if (scoped === runtime) throw new Error("Backend 未隔离 Conversation Scope handle");
  const scopedReply = await scoped.chat("scope prompt");
  if (scopedReply.text !== "scope reply") throw new Error("Backend Scope 对话结果异常");
  if ((await scoped.listSessions()).some((session) => session.id === first.sessionId)) {
    throw new Error("Backend 在 Conversation Scope 间泄漏 Session 历史");
  }
  checks.push("conversation-scope-isolation");

  await backend.shutdown();
  return { backendId: backend.id, checks };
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
