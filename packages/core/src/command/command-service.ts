/**
 * CommandService：命令的解析与执行（核心层）。
 *
 * 原则（docs/00-overview.md §3.4）：
 * - 解析、鉴权、执行在核心层；呈现由渠道层自理
 * - MVP 阶段结果均为纯文本；picker/file/confirm 结构化结果后续引入
 *
 * MVP 命令集：/help /new /session；其余命令在阶段 1 补齐。
 */
import type { ChatService } from "../chat/chat-service.js";
import type { IdentityService, UserRecord } from "../identity/identity-service.js";
import type { UserSpace } from "../userspace/user-space.js";

export interface CommandContext {
  user: UserRecord;
  /** 命令参数（已去掉 "/" 与命令名） */
  args: string;
  chat: ChatService;
  userSpace: UserSpace;
}

export interface CommandResult {
  text: string;
}

interface CommandDef {
  description: string;
  usage: string;
  run(ctx: CommandContext): Promise<CommandResult>;
}

export class CommandService {
  private commands = new Map<string, CommandDef>();

  constructor(
    private readonly chat: ChatService,
    private readonly userSpace: UserSpace,
    private readonly identity: IdentityService,
  ) {
    this.register({
      name: "help",
      description: "显示可用命令",
      usage: "/help",
      run: () =>
        Promise.resolve({
          text: [
            "可用命令：",
            ...[...this.commands.values()].map((c) => `  ${c.usage.padEnd(18)} ${c.description}`),
          ].join("\n"),
        }),
    });
    this.register({
      name: "new",
      description: "开始新会话（清空当前对话上下文）",
      usage: "/new",
      run: async (ctx) => {
        ctx.chat.dropSession(ctx.user.userId);
        return { text: "已开始新会话。" };
      },
    });
    this.register({
      name: "session",
      description: "查看当前会话与空间信息",
      usage: "/session",
      run: async (ctx) => ({
        text: [
          `用户：${ctx.user.displayName}（${ctx.user.userId}）`,
          `家目录：${ctx.userSpace.home(ctx.user.userId)}`,
          `工作区：${ctx.userSpace.workspace(ctx.user.userId)}`,
        ].join("\n"),
      }),
    });
  }

  register(def: { name: string; description: string; usage: string; run: (ctx: CommandContext) => Promise<CommandResult> }): void {
    this.commands.set(def.name, def as CommandDef);
  }

  /** 判断文本是否为命令 */
  isCommand(text: string): boolean {
    return text.startsWith("/");
  }

  /** 解析并执行命令；非命令文本抛出错误 */
  async execute(user: UserRecord, text: string): Promise<CommandResult> {
    const trimmed = text.trim();
    if (!this.isCommand(trimmed)) throw new Error("not a command");
    const body = trimmed.slice(1);
    const spaceIdx = body.indexOf(" ");
    const name = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const args = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1).trim();

    const def = this.commands.get(name);
    if (!def) {
      return { text: `未知命令 /${name}。发送 /help 查看可用命令。` };
    }
    return def.run({ user, args, chat: this.chat, userSpace: this.userSpace });
  }
}
