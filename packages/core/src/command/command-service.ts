/**
 * CommandService：命令解析与执行。
 *
 * 核心返回结构化结果；飞书将 picker 渲染为原生下拉卡片，CLI 则使用文本。
 */
import type { OutgoingMessage } from "../adapter/types.js";
import type { ChatService, ModelInfo } from "../chat/chat-service.js";
import type { UserRecord } from "../identity/identity-service.js";
import type { UserSpace } from "../userspace/user-space.js";

export interface CommandContext {
  user: UserRecord;
  args: string;
  chat: ChatService;
  userSpace: UserSpace;
}

export type CommandResult = OutgoingMessage;

interface CommandDef {
  description: string;
  usage: string;
  run(ctx: CommandContext): Promise<CommandResult>;
}

function modelValue(model: Pick<ModelInfo, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

function contextValue(context: { tokens: number | null; contextWindow: number; percent: number | null } | undefined): string {
  if (!context || context.tokens === null) return "暂不可用";
  const percent = context.percent === null ? "" : `（${context.percent.toFixed(1)}%）`;
  return `${compactTokens(context.tokens)}/${compactTokens(context.contextWindow)}${percent}`;
}

export class CommandService {
  private commands = new Map<string, CommandDef>();

  constructor(
    private readonly chat: ChatService,
    private readonly userSpace: UserSpace,
  ) {
    this.register({
      name: "help",
      description: "显示可用命令",
      usage: "/help",
      run: () =>
        Promise.resolve({
          title: "命令",
          text: [
            "请选择下方功能。",
            "也可在当前聊天发送 `/model`、`/session`、`/status`；发送 `/new` 会清空当前上下文。",
          ].join("\n"),
          fallbackText: [
            "可用命令：",
            ...[...this.commands.values()].map((c) => `  ${c.usage.padEnd(30)} ${c.description}`),
          ].join("\n"),
          status: { state: "info", label: "命令帮助" },
          interaction: {
            type: "picker",
            action: "command.execute",
            placeholder: "选择命令",
            options: [
              { label: "01 · 选择模型", value: "/model" },
              { label: "02 · 查看会话信息", value: "/session" },
              { label: "03 · 查看运行状态", value: "/status" },
            ],
          },
        }),
    });

    this.register({
      name: "new",
      description: "开始新会话",
      usage: "/new",
      run: async (ctx) => {
        await ctx.chat.resetSession(ctx.user.userId);
        return {
          title: "新会话",
          text: "已清空当前对话上下文，下一条消息将进入新会话。",
          status: { state: "success", label: "已重置" },
        };
      },
    });

    this.register({
      name: "session",
      description: "查看当前会话与空间信息",
      usage: "/session",
      run: async (ctx) => {
        const session = await ctx.chat.getSessionStatus(ctx.user.userId);
        return {
          title: "会话信息",
          text: [
            `用户：${ctx.user.displayName}（${ctx.user.userId}）`,
            `家目录：${ctx.userSpace.home(ctx.user.userId)}`,
            `工作区：${ctx.userSpace.workspace(ctx.user.userId)}`,
          ].join("\n"),
          fallbackText: [
            `用户：${ctx.user.displayName}（${ctx.user.userId}）`,
            `模型：${modelValue(session.model)}`,
            `上下文：${contextValue(session.context)}`,
            `家目录：${ctx.userSpace.home(ctx.user.userId)}`,
            `工作区：${ctx.userSpace.workspace(ctx.user.userId)}`,
          ].join("\n"),
          status: {
            state: "info",
            label: "会话正常",
            fields: [
              { label: "模型", value: modelValue(session.model) },
              { label: "上下文", value: contextValue(session.context) },
            ],
          },
        };
      },
    });

    const modelCommand = async (ctx: CommandContext): Promise<CommandResult> =>
      this.handleModelCommand(ctx);
    this.register({
      name: "model",
      description: "查看或切换模型",
      usage: "/model [序号|provider/modelId]",
      run: modelCommand,
    });
    this.register({
      name: "models",
      description: "查看可用模型（/model 的别名）",
      usage: "/models",
      run: modelCommand,
    });

    this.register({
      name: "status",
      description: "查看助手运行状态",
      usage: "/status",
      run: async (ctx) => {
        const session = await ctx.chat.getSessionStatus(ctx.user.userId);
        return {
          title: "运行状态",
          text: "服务运行正常。",
          fallbackText: [
            "服务运行正常。",
            `当前模型：${modelValue(session.model)}`,
            `上下文：${contextValue(session.context)}`,
          ].join("\n"),
          status: {
            state: "success",
            label: "运行正常",
            fields: [
              { label: "模型", value: modelValue(session.model) },
              { label: "上下文", value: contextValue(session.context) },
            ],
          },
        };
      },
    });
  }

  register(def: {
    name: string;
    description: string;
    usage: string;
    run: (ctx: CommandContext) => Promise<CommandResult>;
  }): void {
    this.commands.set(def.name, def as CommandDef);
  }

  isCommand(text: string): boolean {
    return text.startsWith("/");
  }

  private async handleModelCommand(ctx: CommandContext): Promise<CommandResult> {
    const models = await ctx.chat.listModels(ctx.user.userId);
    if (models.length === 0) {
      return {
        title: "模型选择",
        text: "当前没有可用模型，请联系管理员检查 models.json 与 auth.json。",
        status: { state: "error", label: "无可用模型" },
      };
    }

    const arg = ctx.args.trim();
    if (arg && arg !== "list" && arg !== "current") {
      let selected: ModelInfo | undefined;
      if (/^\d+$/.test(arg)) {
        selected = models[Number(arg) - 1];
        if (!selected) throw new Error(`模型序号超出范围: ${arg}`);
      } else {
        const slash = arg.indexOf("/");
        if (slash <= 0 || slash === arg.length - 1) {
          throw new Error("模型格式应为 provider/modelId，例如 my-proxy/glm-5.3-flash");
        }
        const provider = arg.slice(0, slash);
        const id = arg.slice(slash + 1);
        selected = await ctx.chat.switchModel(ctx.user.userId, provider, id);
      }

      if (!selected.current) {
        selected = await ctx.chat.switchModel(ctx.user.userId, selected.provider, selected.id);
      }
      return {
        title: "模型已切换",
        text: `当前模型：${modelValue(selected)}${selected.name && selected.name !== selected.id ? `\n${selected.name}` : ""}`,
        status: { state: "success", label: "切换成功" },
      };
    }

    const current = models.find((m) => m.current) ?? models[0];
    const lines = models.map(
      (model, index) =>
        `${String(index + 1).padStart(2, " ")}. ${model.current ? "* " : "  "}${modelValue(model)}${model.name && model.name !== model.id ? ` — ${model.name}` : ""}`,
    );
    return {
      title: "模型选择",
      text: [
        `当前模型：${modelValue(current)}`,
        "请选择下方模型。也可在当前聊天发送 `/model 3` 按序号切换。",
      ].join("\n"),
      fallbackText: [
        `当前模型：${modelValue(current)}`,
        "",
        "可用模型（发送 `/model 序号` 切换）：",
        ...lines,
      ].join("\n"),
      status: { state: "info", label: "请选择模型" },
      interaction: {
        type: "picker",
        action: "model.select",
        placeholder: "选择要使用的模型",
        selectedValue: modelValue(current),
        options: models.map((model, index) => ({
          label: `${String(index + 1).padStart(2, "0")} · [${model.provider}] ${model.name || model.id}`,
          value: modelValue(model),
        })),
      },
    };
  }

  async execute(user: UserRecord, text: string): Promise<CommandResult> {
    const trimmed = text.trim();
    if (!this.isCommand(trimmed)) throw new Error("not a command");
    const body = trimmed.slice(1);
    const spaceIdx = body.indexOf(" ");
    const name = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1).trim();

    const def = this.commands.get(name);
    if (!def) {
      return {
        title: "未知命令",
        text: `未知命令 /${name}。发送 /help 查看可用命令。`,
        status: { state: "error", label: "命令不存在" },
      };
    }
    return def.run({ user, args, chat: this.chat, userSpace: this.userSpace });
  }
}
