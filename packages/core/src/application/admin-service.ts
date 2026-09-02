/**
 * AdminService：管理操作的唯一实现（docs/00-overview.md §3.5）。
 *
 * 终端命令、对话命令（/admin*）、独立控制台（后续）都是本服务的薄壳。
 * MVP 命令集：model list / user list / user merge；其余在阶段 2 补齐。
 */
import type { GlobalModelCatalog } from "../ports/administration/model-catalog.js";
import type { IdentityService } from "../domain/identity/identity-service.js";

export class AdminService {
  constructor(
    private readonly identity: IdentityService,
    private readonly config: GlobalModelCatalog,
  ) {}

  /** 执行管理命令（如 "model list"、"user merge u_a u_b"），返回文本结果 */
  async execute(args: string): Promise<string> {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const [group, action, ...rest] = parts;
    if (!group) return this.usage();

    if (group === "model") {
      if (action === "list") return await this.modelList();
      return "用法: model list";
    }

    if (group === "user") {
      if (action === "list") return await this.userList();
      if (action === "merge" && rest.length === 2) return await this.userMerge(rest[0], rest[1]);
      return "用法: user list | user merge <from> <to>";
    }

    return this.usage();
  }

  private usage(): string {
    return ["可用管理命令：", "  model list                列出全局模型池", "  user list                 列出所有用户", "  user merge <from> <to>    合并用户身份"].join("\n");
  }

  private async modelList(): Promise<string> {
    const providers = await this.config.listGlobalModels();
    if (providers.length === 0) {
      return "全局模型池为空（仅内置模型可用）。";
    }
    return [
      "全局模型池：",
      ...providers.map(
        (p) => `  ${p.provider}\n${p.models.map((m) => `    - ${m}`).join("\n") || "    (无模型)"}`,
      ),
    ].join("\n");
  }

  private async userList(): Promise<string> {
    const users = await this.identity.listUsers();
    if (users.length === 0) return "暂无用户。";
    return [
      `共 ${users.length} 个用户：`,
      ...users.map(
        (u) =>
          `  ${u.userId}  ${u.displayName}${u.isAdmin ? " [管理员]" : ""}  ${new Date(u.createdAt).toISOString().slice(0, 10)}`,
      ),
    ].join("\n");
  }

  private async userMerge(from: string, to: string): Promise<string> {
    await this.identity.mergeUsers(from, to);
    return `已将 ${from} 的身份绑定合并到 ${to}（家目录跟随 ${to}）。`;
  }
}
