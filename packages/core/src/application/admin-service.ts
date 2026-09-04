/** AdminService：所有管理入口共享的唯一用例实现。 */
import type { GlobalModelCatalog } from "../ports/administration/model-catalog.js";
import type { RuntimeAdministration } from "../ports/administration/runtime-administration.js";
import type { IdentityService } from "../domain/identity/identity-service.js";

export class AdminService {
  constructor(
    private readonly identity: IdentityService,
    private readonly config: GlobalModelCatalog,
    private readonly runtimes?: RuntimeAdministration,
  ) {}

  async execute(args: string): Promise<string> {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const [group, action, ...rest] = parts;
    if (!group) return this.usage();
    if (group === "model") return action === "list" ? this.modelList() : "用法: model list";
    if (group === "user") {
      if (action === "list") return this.userList();
      if (action === "merge" && rest.length === 2) return this.userMerge(rest[0]!, rest[1]!);
      if ((action === "enable" || action === "disable") && rest.length === 1) return this.userStatus(rest[0]!, action === "enable" ? "active" : "disabled");
      return "用法: user list | user merge <from> <to> | user enable|disable <userId>";
    }
    if (group === "admin") {
      if ((action === "grant" || action === "revoke") && rest.length === 1) return this.setAdmin(rest[0]!, action === "grant");
      return "用法: admin grant|revoke <userId>";
    }
    if (group === "runtime") {
      if (action === "list") return this.runtimeList();
      if (action === "abort" && rest.length === 1) return this.runtimeAbort(rest[0]!);
      if (action === "invalidate" && rest.length === 1) return this.runtimeInvalidate(rest[0]!);
      return "用法: runtime list | runtime abort|invalidate <userId>";
    }
    return this.usage();
  }

  private usage(): string {
    return [
      "可用管理命令：",
      "  model list",
      "  user list",
      "  user merge <from> <to>",
      "  user enable|disable <userId>",
      "  admin grant|revoke <userId>",
      "  runtime list",
      "  runtime abort|invalidate <userId>",
    ].join("\n");
  }

  private async modelList(): Promise<string> {
    const providers = await this.config.listGlobalModels();
    if (providers.length === 0) return "全局模型池为空（仅内置模型可用）。";
    return ["全局模型池：", ...providers.map((p) => `  ${p.provider}\n${p.models.map((m) => `    - ${m}`).join("\n") || "    (无模型)"}`)].join("\n");
  }

  private async userList(): Promise<string> {
    const users = await this.identity.listUsers();
    if (users.length === 0) return "暂无用户。";
    return [
      `共 ${users.length} 个用户：`,
      ...users.map((u) => `  ${u.userId}  ${u.displayName}${u.isAdmin ? " [管理员]" : ""}${u.status === "disabled" ? " [已禁用]" : ""}  ${new Date(u.createdAt).toISOString().slice(0, 10)}`),
    ].join("\n");
  }

  private async userMerge(from: string, to: string): Promise<string> {
    await this.identity.mergeUsers(from, to);
    await this.runtimes?.invalidateUser(from);
    return `已将 ${from} 的身份绑定合并到 ${to}（家目录跟随 ${to}）。`;
  }

  private async userStatus(userId: string, status: "active" | "disabled"): Promise<string> {
    await this.identity.setStatus(userId, status);
    if (status === "disabled") {
      await this.runtimes?.abortUser(userId);
      await this.runtimes?.invalidateUser(userId);
    }
    return status === "active" ? `已启用用户 ${userId}。` : `已禁用用户 ${userId}，并终止其活动 runtime。`;
  }

  private async setAdmin(userId: string, isAdmin: boolean): Promise<string> {
    await this.identity.setAdmin(userId, isAdmin);
    return isAdmin ? `已授予 ${userId} 管理员权限。` : `已撤销 ${userId} 管理员权限。`;
  }

  private requireRuntimes(): RuntimeAdministration {
    if (!this.runtimes) throw new Error("当前 Agent Backend 不支持 runtime 管理。 ");
    return this.runtimes;
  }

  private async runtimeList(): Promise<string> {
    const items = await this.requireRuntimes().listActiveRuntimes();
    if (items.length === 0) return "当前没有活动用户 runtime。";
    return ["活动 runtime：", ...items.map((item) => `  ${item.userId}${item.conversationScope ? `  ${item.conversationScope.kind}:${item.conversationScope.key}` : ""}  ${item.activeOperation ?? "idle"}${item.queued ? ` [queued:${item.queuedRequests}]` : ""}${item.cached ? " [cached]" : ""}`)].join("\n");
  }

  private async runtimeAbort(userId: string): Promise<string> {
    const result = await this.requireRuntimes().abortUser(userId);
    return `用户 ${userId}：${result.aborted ? "已中止活动操作" : "无活动操作"}，${result.clearedQueuedRequests ? "已取消等待请求" : "无等待请求"}。`;
  }

  private async runtimeInvalidate(userId: string): Promise<string> {
    const invalidated = await this.requireRuntimes().invalidateUser(userId);
    return invalidated ? `已使 ${userId} 的 runtime 失效。` : `${userId} 当前没有 runtime 缓存。`;
  }
}
