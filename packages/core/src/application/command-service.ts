/**
 * CommandService：命令解析与执行。
 *
 * 核心返回结构化结果；飞书将 picker 渲染为原生下拉卡片，CLI 则使用文本。
 */
import { randomUUID } from "node:crypto";
import type { ActionButton, ConversationScope, OutgoingMessage, PlatformRequestContext } from "../ports/platform/types.js";
import type { AgentBackend, UserAgentRuntime } from "../ports/agent/agent-backend.js";
import type { BackendAuthEvent, ModelInfo } from "../ports/agent/types.js";
import { requestAuthenticationInput } from "./auth-input.js";
import type { FileDeliveryService } from "../domain/delivery/file-delivery-service.js";
import type { UserRecord } from "../domain/identity/identity-service.js";
import type {
  ProviderDraft,
  ProviderInfo,
  ProviderManagement,
  ProviderProtocolChoice,
} from "../ports/provider/provider-management.js";
import type { UserSpace } from "../domain/userspace/user-space.js";

export interface CommandContext {
  user: UserRecord;
  args: string;
  chat: UserAgentRuntime;
  userSpace: UserSpace;
  requestContext?: PlatformRequestContext;
}

export type CommandResult = OutgoingMessage;

interface CommandDef {
  name: string;
  description: string;
  usage: string;
  group: "common" | "model" | "advanced";
  run(ctx: CommandContext): Promise<CommandResult>;
}

/** 兼容 pi 原生习惯的斜杠命令别名，统一转发到 DI 核心命令，不建立平行逻辑。 */
const COMMAND_ALIASES: Record<string, { command: string; prefixArgs: string }> = {
  login: { command: "provider", prefixArgs: "auth" },
  logout: { command: "provider", prefixArgs: "logout" },
};

const THINKING_LABELS: Record<string, string> = {
  off: "关闭",
  minimal: "最小",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
};

function thinkingLabel(level: string): string {
  return THINKING_LABELS[level] ? `${THINKING_LABELS[level]}（${level}）` : level;
}

function providerProtocolLabel(api: string): string {
  return api;
}

function modelValue(model: Pick<ModelInfo, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

const NON_CHAT_MODEL_RE = /(?:^|[-_/.])(?:tts|image|img|imagen|dall-e|embedding|embed|rerank|whisper|transcribe|audio|speech|realtime|moderation|video|veo|sora|banana)(?:$|[-_/.])/i;

/** 对话模型优先排在前面，tts/image/embedding 等非对话模型靠后（保持各自相对顺序）。 */
function sortModelsForDisplay(models: ModelInfo[]): ModelInfo[] {
  const chat: ModelInfo[] = [];
  const other: ModelInfo[] = [];
  for (const model of models) {
    if (NON_CHAT_MODEL_RE.test(model.id)) other.push(model);
    else chat.push(model);
  }
  return [...chat, ...other];
}

function filterModelsByQuery(models: ModelInfo[], query: string): ModelInfo[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return models;
  return models.filter((model) => {
    const haystack = `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

function sessionFile(value: string | undefined): string {
  if (!value) return "内存会话";
  return value.split(/[\\/]/).at(-1) || value;
}

function contextValue(context: { tokens: number | null; contextWindow: number; percent: number | null } | undefined): string {
  if (!context || context.tokens === null) return "暂不可用";
  const percent = context.percent === null ? "" : `（${context.percent.toFixed(1)}%）`;
  return `${compactTokens(context.tokens)}/${compactTokens(context.contextWindow)}${percent}`;
}

function sessionTitle(session: { name?: string; firstMessage: string; id: string }): string {
  const text = session.name || session.firstMessage || `会话 ${session.id.slice(0, 8)}`;
  return text.replace(/\s+/g, " ").trim().slice(0, 64);
}

function fileSize(value: number): string {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function localDate(date: Date): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

const IMPORT_CONFIRM_TTL_MS = 10 * 60 * 1000;

export class CommandService {
  private commands = new Map<string, CommandDef>();
  private readonly pendingImports = new Map<string, { userId: string; relativePath: string; expiresAt: number }>();

  constructor(
    private readonly chat: AgentBackend,
    private readonly userSpace: UserSpace,
    private readonly provider: ProviderManagement,
    private readonly fileDelivery?: FileDeliveryService,
  ) {
    this.register({
      name: "help",
      description: "显示可用命令",
      usage: "/help",
      group: "common",
      run: async (ctx) => {
        const visibleCommands = [...this.commands.values()].filter((command) => this.supportsCommand(command.name));
        const groups: Array<{ key: CommandDef["group"]; label: string }> = [
          { key: "common", label: "常用命令" },
          { key: "model", label: "模型与配置" },
          { key: "advanced", label: "会话进阶" },
        ];
        const richSections: string[] = [];
        const plainSections: string[] = ["可用命令："];
        for (const group of groups) {
          const items = visibleCommands.filter((command) => command.group === group.key);
          if (items.length === 0) continue;
          richSections.push(
            `**${group.label}**`,
            ...items.map((command) => `- \`/${command.name}\` — ${command.description}`),
            "",
          );
          plainSections.push(
            `[${group.label}]`,
            ...items.map((command) => `  ${command.usage.padEnd(32)} ${command.description}`),
          );
        }
        if (this.chat.capabilities.conversation.directShell) {
          richSections.push(
            "**直接终端**",
            "- `!command` — 执行命令并将输出加入上下文",
            "- `!!command` — 执行命令（仅展示输出，不进入上下文）",
            "",
          );
          plainSections.push(
            "[直接终端]",
            "  !command                         执行命令并将输出加入当前上下文",
            "  !!command                        执行命令（仅查看输出，不进入模型上下文）",
          );
        }
        if (ctx.user.isAdmin) {
          richSections.push(
            "**管理员**",
            "- `/admin ...` — 管理全局模型、用户与运行中会话",
            "",
          );
          plainSections.push(
            "[管理员]",
            "  /admin ...                       管理全局模型、用户与运行中会话",
          );
        }
        let dynamic: Awaited<ReturnType<UserAgentRuntime["listResourceCommands"]>> = [];
        try {
          dynamic = await ctx.chat.listResourceCommands();
        } catch {
          // 静态帮助不依赖模型或凭据；runtime 不可创建时只省略动态 pi 资源命令。
        }
        const dynamicLines = dynamic.map((command) =>
          `- \`/${command.name}\` — ${command.description || (command.kind === "skill" ? "pi Skill" : command.kind === "prompt" ? "pi Prompt Template" : "pi Extension command")}`,
        );
        if (dynamicLines.length > 0) {
          richSections.push("**已加载的 pi 资源命令**", ...dynamicLines);
          plainSections.push(
            "[已加载的 pi 资源命令]",
            ...dynamic.map((command) => `  /${command.name}  ${command.description ?? command.kind}`),
          );
        }
        const quickButtons: ActionButton[] = [];
        if (this.supportsCommand("model")) {
          quickButtons.push({ label: "切换模型", action: "model.picker", value: "open", style: "primary" });
        }
        if (this.supportsCommand("session")) {
          quickButtons.push({ label: "会话信息", action: "session.info", value: "open", style: "default" });
        }
        if (this.supportsCommand("resume")) {
          quickButtons.push({ label: "历史会话", action: "session.resume.picker", value: "open", style: "default" });
        }
        if (this.supportsCommand("settings")) {
          quickButtons.push({ label: "个人设置", action: "settings.open", value: "open", style: "default" });
        }
        const text = richSections.join("\n").trimEnd();
        return {
          title: "支持的命令",
          text,
          fallbackText: plainSections.join("\n"),
          ...(quickButtons.length > 0 ? { interaction: { type: "actions" as const, buttons: quickButtons } } : {}),
        };
      },
    });

    this.register({
      name: "new",
      description: "开始新会话",
      usage: "/new",
      group: "common",
      run: async (ctx) => {
        await ctx.chat.resetSession();
        return {
          title: "新会话",
          text: "已创建新会话，下一条消息将使用空白上下文。",
        };
      },
    });

    this.register({
      name: "name",
      description: "查看或设置当前会话名称",
      usage: "/name [名称]",
      group: "common",
      run: async (ctx) => {
        const name = ctx.args.trim();
        if (!name) {
          const current = await ctx.chat.getSessionName();
          return current
            ? { title: "会话名称", text: current }
            : { title: "会话名称", text: "当前会话尚未命名。使用 `/name 名称` 设置。" };
        }
        const saved = await ctx.chat.setSessionName(name);
        return {
          title: "会话名称已设置",
          text: saved === name ? saved : `${saved}\n原名称已按 pi 规则规范化。`,
        };
      },
    });

    this.register({
      name: "fork",
      description: "从历史用户消息处分叉会话",
      usage: "/fork [序号|entryId]",
      group: "advanced",
      run: async (ctx) => this.handleForkCommand(ctx),
    });

    this.register({
      name: "clone",
      description: "从当前节点克隆新会话",
      usage: "/clone",
      group: "advanced",
      run: async (ctx) => {
        const cloned = await ctx.chat.cloneSession();
        return {
          title: "会话已克隆",
          text: [
            `- 会话 ID：\`${cloned.id}\``,
            `- 模型：\`${modelValue(cloned.model)}\``,
            `- 上下文：${contextValue(cloned.context)}`,
          ].join("\n"),
        };
      },
    });

    this.register({
      name: "tree",
      description: "查看或切换对话历史节点",
      usage: "/tree [序号|entryId]",
      group: "advanced",
      run: async (ctx) => this.handleTreeCommand(ctx),
    });

    this.register({
      name: "export",
      description: "导出当前会话（支持一键发送到聊天）",
      usage: "/export [相对路径.html|相对路径.jsonl]",
      group: "advanced",
      run: async (ctx) => this.handleExportCommand(ctx),
    });

    this.register({
      name: "import",
      description: "从工作区 JSONL 导入会话",
      usage: "/import <相对路径.jsonl>",
      group: "advanced",
      run: async (ctx) => this.handleImportCommand(ctx),
    });

    this.register({
      name: "reload",
      description: "重载当前用户的 pi 资源",
      usage: "/reload",
      group: "model",
      run: async (ctx) => {
        await ctx.chat.reload();
        return {
          title: "资源已重载",
          text: "已重载扩展、技能、提示模板和上下文文件。",
        };
      },
    });

    this.register({
      name: "abort",
      description: "中止当前生成并取消等待请求",
      usage: "/abort",
      group: "common",
      run: async (ctx) => {
        const result = await ctx.chat.abort();
        return {
          title: "中止请求",
          text: result.aborted
            ? "已中止当前生成，并取消尚未开始的等待请求。"
            : result.clearedQueuedRequests
              ? "当前没有生成中的请求；已取消尚未开始的等待请求。"
              : "当前没有正在生成或等待中的请求。",
        };
      },
    });

    this.register({
      name: "compact",
      description: "压缩当前会话上下文",
      usage: "/compact [压缩重点]",
      group: "common",
      run: async (ctx) => {
        try {
          const result = await ctx.chat.compact(ctx.args);
          const savedPct =
            result.estimatedTokensAfter !== undefined && result.tokensBefore > 0
              ? Math.max(0, Math.round(((result.tokensBefore - result.estimatedTokensAfter) / result.tokensBefore) * 100))
              : undefined;
          return {
            title: "上下文已压缩",
            text: [
              result.estimatedTokensAfter !== undefined
                ? `- 压缩效果：${compactTokens(result.tokensBefore)} → ${compactTokens(result.estimatedTokensAfter)} tokens${savedPct !== undefined ? `（节省 ${savedPct}%）` : ""}`
                : `- 压缩前：${compactTokens(result.tokensBefore)} tokens（摘要已写入当前会话）`,
            ].join("\n"),
            status: {
              state: "success",
              label: "压缩完成",
              fields: [
                { label: "模型", value: modelValue(result.model) },
                { label: "上下文", value: contextValue(result.context) },
              ],
            },
          };
        } catch (error) {
          if (
            error instanceof Error &&
            (error.message === "当前上下文较短，暂不需要压缩。" ||
              error.message === "当前会话没有可压缩的上下文。")
          ) {
            return { title: "无需压缩", text: error.message };
          }
          throw error;
        }
      },
    });

    this.register({
      name: "resume",
      description: "查看或恢复历史会话",
      usage: "/resume [序号|sessionId]",
      group: "common",
      run: async (ctx) => this.handleResumeCommand(ctx),
    });

    this.register({
      name: "session",
      description: "查看当前会话统计",
      usage: "/session",
      group: "common",
      run: async (ctx) => {
        const stats = await ctx.chat.getSessionStats();
        let activeModelText: string | undefined;
        let thinkingText: string | undefined;
        if (this.supportsCommand("model")) {
          try {
            const models = await ctx.chat.listModels();
            const currentModel = models.find((item) => item.current);
            if (currentModel) activeModelText = modelValue(currentModel);
          } catch {
            // 忽略未配置模型情况
          }
        }
        if (this.supportsCommand("thinking")) {
          try {
            const thinking = await ctx.chat.getThinking();
            if (thinking.supported) thinkingText = thinkingLabel(thinking.current);
          } catch {
            // 忽略不支持思考等级情况
          }
        }
        const input = stats.tokens.input + stats.tokens.cacheRead + stats.tokens.cacheWrite;
        const cacheLines = input > 0 && (stats.tokens.cacheRead > 0 || stats.tokens.cacheWrite > 0)
          ? [
              `  - 已缓存：${stats.tokens.cacheRead.toLocaleString()}（${((stats.tokens.cacheRead / input) * 100).toFixed(1)}%）`,
              `  - 未缓存：${(stats.tokens.input + stats.tokens.cacheWrite).toLocaleString()}${stats.tokens.cacheWrite > 0 ? `（含写入缓存 ${stats.tokens.cacheWrite.toLocaleString()}）` : ""}`,
            ]
          : [];
        const breakdown = stats.usageBreakdown ?? [];
        const cacheWaste = stats.cacheWaste;
        const costLines = stats.cost > 0 || (cacheWaste?.missedTokens ?? 0) > 0
          ? [
              "",
              "**费用**",
              `- 总计：\`$${stats.cost.toFixed(3)}\``,
              ...(breakdown.length > 1
                ? breakdown.map((item) => `  - \`${item.key}\`：\`$${item.cost.toFixed(3)}\`（${compactTokens(item.tokens)} tokens）`)
                : []),
              ...((cacheWaste?.missedTokens ?? 0) > 0
                ? [`- 缓存重复计费：${cacheWaste!.missedCost >= 0.0001 ? `\`$${cacheWaste!.missedCost.toFixed(3)}\`，` : ""}${cacheWaste!.missedTokens.toLocaleString()} tokens（${cacheWaste!.missCount} 次）`]
                : []),
            ]
          : [];
        return {
          title: "会话信息",
          text: [
            "**概况**",
            ...(stats.sessionName ? [`- 名称：${stats.sessionName}`] : []),
            ...(activeModelText ? [`- 模型：\`${activeModelText}\`${thinkingText ? ` · 思考 ${thinkingText}` : ""}`] : []),
            ...(stats.contextUsage ? [`- 上下文：${contextValue(stats.contextUsage)}`] : []),
            `- ID：\`${stats.sessionId}\``,
            `- 文件：\`${sessionFile(stats.sessionFile)}\``,
            "",
            "**消息**",
            `- 总计：${stats.totalMessages}（用户 ${stats.userMessages} · 助手 ${stats.assistantMessages}）`,
            `- 工具：${stats.toolCalls} 次调用 / ${stats.toolResults} 条结果`,
            "",
            "**Tokens**",
            `- 输入：${input.toLocaleString()}`,
            ...cacheLines,
            `- 输出：${stats.tokens.output.toLocaleString()}`,
            `- 总计：${stats.tokens.total.toLocaleString()}`,
            ...costLines,
          ].join("\n"),
        };
      },
    });

    const modelCommand = async (ctx: CommandContext): Promise<CommandResult> =>
      this.handleModelCommand(ctx);
    this.register({
      name: "model",
      description: "查看或切换模型（加 --default 设为默认）",
      usage: "/model [序号|provider/modelId] [--default]",
      group: "model",
      run: modelCommand,
    });
    this.register({
      name: "thinking",
      description: "查看或切换思考等级（加 --default 设为默认）",
      usage: "/thinking [等级] [--default]",
      group: "model",
      run: async (ctx) => this.handleThinkingCommand(ctx),
    });
    this.register({
      name: "settings",
      description: "查看或修改个人用户设置",
      usage: "/settings [设置项]",
      group: "model",
      run: async (ctx) => this.handleSettingsCommand(ctx),
    });
    this.register({
      name: "scoped-models",
      description: "筛选常用模型（控制 /model 可选列表）",
      usage: "/scoped-models [toggle|save|reset]",
      group: "model",
      run: async (ctx) => this.handleScopedModelsCommand(ctx),
    });
    this.register({
      name: "provider",
      description: "管理个人供应商与认证（也支持 /login、/logout）",
      usage: "/provider [add|edit|remove|reset|auth|logout]",
      group: "model",
      run: async (ctx) => this.handleProviderCommand(ctx),
    });

  }

  register(def: CommandDef): void {
    this.commands.set(def.name, def);
  }

  private supportsCommand(name: string): boolean {
    const caps = this.chat.capabilities;
    switch (name) {
      case "new":
        return caps.sessions.newSession;
      case "name":
        return caps.sessions.naming;
      case "resume":
        return caps.sessions.resume;
      case "session":
        return caps.sessions.statistics;
      case "fork":
      case "clone":
        return caps.sessions.fork;
      case "tree":
        return caps.sessions.tree;
      case "export":
        return caps.sessions.export.length > 0;
      case "import":
        return caps.sessions.import;
      case "reload":
        return caps.resources.reload;
      case "abort":
        return caps.conversation.abort;
      case "compact":
        return caps.conversation.compaction;
      case "model":
        return caps.models.selection;
      case "thinking":
        return caps.models.thinking;
      case "scoped-models":
        return caps.models.scopedModels;
      case "settings":
        return caps.settings;
      case "provider":
        return this.provider.capabilities.list ||
          this.provider.capabilities.customProviders ||
          this.provider.capabilities.builtInOverrides ||
          caps.authentication.length > 0;
      default:
        return true;
    }
  }

  isCommand(text: string): boolean {
    return text.startsWith("/");
  }

  hasCommand(text: string): boolean {
    if (!this.isCommand(text)) return false;
    const body = text.trim().slice(1);
    const spaceIdx = body.indexOf(" ");
    const rawName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const resolved = COMMAND_ALIASES[rawName]?.command ?? rawName;
    return this.commands.has(resolved);
  }

  private providerProtocolResult(choice: ProviderProtocolChoice): CommandResult {
    return {
      title: "选择 API 协议",
      text: [
        `Provider：${choice.providerId}`,
        `Base URL：${choice.baseUrl}`,
        "无法仅根据地址可靠判断接口协议，请选择服务商文档声明的协议类型。",
      ].join("\n"),
      fallbackText: [
        `Provider：${choice.providerId}`,
        `Base URL：${choice.baseUrl}`,
        "请选择 API 协议：",
        `1. openai-completions — /provider protocol ${choice.token} openai-chat`,
        `2. openai-responses — /provider protocol ${choice.token} openai-responses`,
        `3. anthropic-messages — /provider protocol ${choice.token} anthropic`,
        `4. google-generative-ai — /provider protocol ${choice.token} gemini`,
      ].join("\n"),
      interaction: {
        type: "picker",
        action: "provider.protocol",
        placeholder: "选择 API 协议",
        options: [
          { label: "openai-completions（多数兼容网关）", value: `${choice.token}|openai-chat` },
          { label: "openai-responses", value: `${choice.token}|openai-responses` },
          { label: "anthropic-messages", value: `${choice.token}|anthropic` },
          { label: "google-generative-ai", value: `${choice.token}|gemini` },
        ],
      },
    };
  }

  private providerDraftResult(draft: ProviderDraft): CommandResult {
    const discovery = draft.preserveBuiltInModels
      ? "保留 pi 内置模型目录，不执行发现"
      : draft.discovery === "success"
        ? `成功，发现 ${draft.models.length} 个模型`
        : draft.discovery === "unsupported"
          ? "当前 API 类型不支持自动发现"
          : `失败${draft.discoveryError ? `（${draft.discoveryError}）` : ""}`;
    const warnings = draft.missingRequestedModels.length > 0
      ? [`未在发现结果中找到：${draft.missingRequestedModels.join("、")}（仍会按用户输入保存）`]
      : [];
    return {
      title: "确认供应商配置",
      text: [
        `供应商：${draft.providerId}`,
        `接口：${providerProtocolLabel(draft.protocol)}`,
        `Base URL：${draft.baseUrl}`,
        `模型发现：${discovery}`,
        draft.preserveBuiltInModels
          ? "模型：保留 pi 内置目录"
          : `将保存模型：${draft.models.length > 0 ? draft.models.map((item) => item.id).join("、") : "空列表"}`,
        ...warnings,
        draft.authConfigured ? "认证：已配置" : "认证：尚未配置；确认保存后将继续安全认证。",
      ].join("\n"),
      fallbackText: [
        `供应商配置待确认：${draft.providerId}`,
        `接口：${providerProtocolLabel(draft.protocol)}`,
        `Base URL：${draft.baseUrl}`,
        `模型发现：${discovery}`,
        `模型：${draft.preserveBuiltInModels ? "保留 pi 内置目录" : draft.models.map((item) => item.id).join(", ") || "（空）"}`,
        `确认：/provider save ${draft.token}`,
        `取消：/provider cancel ${draft.token}`,
      ].join("\n"),
      interaction: {
        type: "confirmation",
        confirmLabel: "确认保存",
        cancelLabel: "取消",
        confirmAction: "provider.save",
        cancelAction: "provider.cancel",
        token: draft.token,
        confirmTitle: "确认保存供应商配置",
        confirmText: `确认将供应商 ${draft.providerId} 的配置写入当前用户的模型配置？`,
      },
    };
  }

  private async handleProviderCommand(ctx: CommandContext): Promise<CommandResult> {
    const [subcommandRaw = "list", ...rest] = ctx.args.trim().split(/\s+/).filter(Boolean);
    const subcommand = subcommandRaw.toLowerCase();
    if (subcommand === "list") {
      const [configured, methods, credentials] = await Promise.all([
        this.provider.list(ctx.user.userId),
        ctx.chat.listLoginMethods(),
        ctx.chat.listStoredCredentials(),
      ]);
      const entries = new Map<string, { name: string; methods: string[]; configured?: ProviderInfo; stored: boolean }>();
      for (const method of methods) {
        const entry = entries.get(method.providerId) ?? { name: method.providerName, methods: [], stored: false };
        entry.methods.push(method.type === "oauth" ? "OAuth" : "API Key");
        entries.set(method.providerId, entry);
      }
      for (const item of configured) {
        const entry = entries.get(item.id) ?? { name: item.name ?? item.id, methods: [], stored: false };
        entry.configured = item;
        entries.set(item.id, entry);
      }
      for (const credential of credentials) {
        const entry = entries.get(credential.providerId) ?? { name: credential.providerName, methods: [], stored: false };
        entry.stored = true;
        entries.set(credential.providerId, entry);
      }
      const sortedEntries = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b));
      const activeEntries = sortedEntries.filter(([, entry]) => Boolean(entry.configured || entry.stored));
      const unconfiguredBuiltIns = sortedEntries.filter(([, entry]) => !entry.configured && !entry.stored);
      const formatRichEntry = ([id, entry]: [string, { name: string; methods: string[]; configured?: ProviderInfo; stored: boolean }]) => {
        const config = entry.configured ? `自定义 · ${entry.configured.models.length} 个模型` : "内置";
        const auth = entry.stored || entry.configured?.authConfigured ? "已认证" : entry.methods.length > 0 ? `可认证：${[...new Set(entry.methods)].join("/")}` : "外部认证";
        return `- \`${id}\`（${entry.name}）· ${config} · ${auth}`;
      };
      const richSections: string[] = [];
      if (activeEntries.length > 0) {
        richSections.push("**已配置 / 已认证**", ...activeEntries.map(formatRichEntry));
      } else {
        richSections.push("尚未配置个人供应商或认证凭据。");
      }
      if (unconfiguredBuiltIns.length > 0) {
        const sample = unconfiguredBuiltIns.slice(0, 5).map(([id]) => `\`${id}\``).join("、");
        const more = unconfiguredBuiltIns.length > 5 ? " 等" : "";
        richSections.push(
          "",
          `另有 ${unconfiguredBuiltIns.length} 个内置供应商可直接接入（${sample}${more}），点击下方「登录认证」选择即可。`,
        );
      }
      const plainLines = sortedEntries.map(([id, entry]) => {
        const config = entry.configured ? `自定义 · ${entry.configured.models.length} 个模型` : "内置";
        const auth = entry.stored || entry.configured?.authConfigured ? "已认证" : entry.methods.length > 0 ? `可认证：${[...new Set(entry.methods)].join("/")}` : "外部认证";
        return `${id} · ${entry.name} · ${config} · ${auth}`;
      });
      const quickButtons: ActionButton[] = [];
      if (methods.length > 0) {
        quickButtons.push({ label: "登录认证", action: "provider.auth.picker", value: "open", style: "primary" });
      }
      if (credentials.length > 0) {
        quickButtons.push({ label: "退出登录", action: "provider.logout.picker", value: "open", style: "default" });
      }
      return {
        title: "供应商管理",
        text: sortedEntries.length > 0 ? richSections.join("\n") : "当前没有可用供应商。",
        fallbackText: [
          "供应商：",
          ...plainLines.map((line) => `- ${line}`),
          "",
          "认证：/provider auth <provider>（或 /login）",
          "退出：/provider logout <provider>（或 /logout）",
          "添加：/provider add <名称> <Base URL> [模型ID,模型ID]",
        ].join("\n"),
        ...(quickButtons.length > 0 ? { interaction: { type: "actions" as const, buttons: quickButtons } } : {}),
      };
    }
    if (subcommand === "protocol") {
      const [token, api] = rest;
      if (!token || !api) throw new Error("缺少协议选择参数。");
      return this.providerDraftResult(await this.provider.chooseProtocol(ctx.user.userId, token, api));
    }
    if (subcommand === "save") {
      const token = rest[0];
      if (!token) throw new Error("缺少供应商配置确认 token。");
      const saved = await this.provider.commit(ctx.user.userId, token);
      await ctx.chat.invalidate();
      if (!saved.authConfigured && (ctx.requestContext?.requestSecret || ctx.requestContext?.onProgress)) {
        return this.handleProviderAuth(ctx, saved.id, {
          title: "供应商已保存，继续认证",
          prefix: [`${saved.id} · ${saved.protocol ? providerProtocolLabel(saved.protocol) : "pi 内置协议"}`, `模型：${saved.builtInOverride ? "保留 pi 内置目录" : saved.models.map((item) => item.id).join("、") || "空列表"}`],
        });
      }
      return {
        title: "供应商已保存",
        text: [
          `${saved.id} · ${saved.protocol ? providerProtocolLabel(saved.protocol) : "pi 内置协议"}`,
          `模型：${saved.builtInOverride ? "保留 pi 内置目录" : saved.models.map((item) => item.id).join("、") || "空列表"}`,
          saved.authConfigured
            ? "认证已配置。可使用 /model 选择模型。"
            : `当前渠道未继续安全认证；使用 /provider auth ${saved.id} 完成认证。`,
        ].join("\n"),
      };
    }
    if (subcommand === "cancel") {
      const token = rest[0];
      return { title: "供应商配置", text: token && this.provider.cancel(ctx.user.userId, token) ? "已取消。" : "请求不存在或已过期。" };
    }
    if (subcommand === "auth") return this.handleProviderAuth(ctx, rest.join(" "));
    if (subcommand === "logout") return this.handleProviderLogout(ctx, rest.join(" "));
    if (subcommand === "reset") {
      const providerId = rest[0];
      const confirmed = rest[1] === "--confirm";
      if (!providerId) throw new Error("用法：/provider reset <id> [--confirm]");
      const current = await this.provider.get(ctx.user.userId, providerId);
      if (!current) throw new Error(`供应商用户覆盖不存在: ${providerId}`);
      if (!current.builtInOverride) throw new Error("自定义供应商不能 reset；请使用 /provider remove。");
      if (!confirmed) {
        return {
          title: "确认重置供应商",
          text: [
            `- Provider：\`${providerId}\``,
            "将删除用户级 Base URL 覆盖并恢复 pi 内置配置，个人凭据不受影响。",
          ].join("\n"),
          fallbackText: [
            `确认重置供应商：${providerId}`,
            "将删除用户级 Base URL 覆盖并恢复 pi 内置配置。",
            `确认后发送：/provider reset ${providerId} --confirm`,
          ].join("\n"),
          interaction: {
            type: "confirmation",
            confirmAction: "provider.reset.confirm",
            cancelAction: "provider.reset.cancel",
            token: providerId,
            confirmLabel: "确认重置",
            cancelLabel: "取消",
            confirmTitle: "确认重置供应商",
            confirmText: `确认删除 ${providerId} 的用户级覆盖并恢复 pi 内置配置？`,
          },
        };
      }
      await this.provider.reset(ctx.user.userId, providerId);
      await ctx.chat.invalidate();
      return { title: "供应商已重置", text: `${providerId} 已恢复 pi 内置配置；用户认证未删除。` };
    }
    if (subcommand === "remove") {
      const providerId = rest[0];
      const confirmed = rest[1] === "--confirm";
      if (!providerId) throw new Error("用法：/provider remove <id> [--confirm]");
      const current = await this.provider.get(ctx.user.userId, providerId);
      if (!current) throw new Error(`供应商不存在: ${providerId}`);
      if (!confirmed) {
        return {
          title: "确认删除供应商",
          text: [
            `- Provider：\`${providerId}\``,
            `- 模型数：${current.models.length} 个`,
            "删除后用户个人凭据不受影响。",
          ].join("\n"),
          fallbackText: [
            `确认删除供应商：${providerId}（${current.models.length} 个模型）`,
            `确认后发送：/provider remove ${providerId} --confirm`,
          ].join("\n"),
          interaction: {
            type: "confirmation",
            confirmAction: "provider.remove.confirm",
            cancelAction: "provider.remove.cancel",
            token: providerId,
            confirmLabel: "确认删除",
            cancelLabel: "取消",
            confirmTitle: "确认删除供应商",
            confirmText: `确认删除个人供应商 ${providerId} 的配置？`,
          },
        };
      }
      await this.provider.remove(ctx.user.userId, providerId);
      await ctx.chat.invalidate();
      return { title: "供应商已删除", text: providerId };
    }
    if (subcommand === "add" || subcommand === "edit") {
      const [providerId, baseUrl, modelList = ""] = rest;
      if (!providerId || !baseUrl) {
        throw new Error(`用法：/provider ${subcommand} <名称> <Base URL> [模型ID,模型ID]`);
      }
      const result = await this.provider.prepareAuto(
        ctx.user.userId,
        subcommand,
        providerId,
        baseUrl,
        modelList.split(","),
      );
      return result.kind === "protocol-choice"
        ? this.providerProtocolResult(result)
        : this.providerDraftResult(result);
    }
    throw new Error("用法：/provider [add|edit|remove|reset|auth|logout]；发送 /provider 查看列表。");
  }

  private settingsResult(settings: Awaited<ReturnType<UserAgentRuntime["getSafeSettings"]>>): CommandResult {
    const items = [
      { key: "autoCompact", label: "自动压缩上下文", value: settings.autoCompact },
      { key: "autoRetry", label: "模型错误自动重试", value: settings.autoRetry },
      { key: "blockImages", label: "禁止向模型发送图片", value: settings.blockImages },
      { key: "enableSkillCommands", label: "启用 /skill:name 命令", value: settings.enableSkillCommands },
    ];
    return {
      title: "用户设置",
      text: [
        ...items.map((item) => `${item.label}：${item.value ? "开启" : "关闭"}`),
        "点击下方按钮可立即切换并写入 settings.json。",
      ].join("\n"),
      fallbackText: [
        "用户设置：",
        ...items.map((item, index) => `${index + 1}. ${item.label}: ${item.value ? "on" : "off"} — /settings ${item.key} ${item.value ? "off" : "on"}`),
      ].join("\n"),
      interaction: {
        type: "actions",
        buttons: items.map((item) => ({
          label: `${item.value ? "✓" : "○"} ${item.label}`,
          action: "settings.toggle",
          value: `${item.key}|${item.value ? "off" : "on"}`,
          style: item.value ? "primary" : "default",
        })),
      },
    };
  }

  private async handleSettingsCommand(ctx: CommandContext): Promise<CommandResult> {
    const args = ctx.args.trim().split(/\s+/).filter(Boolean);
    if (args.length === 0) return this.settingsResult(await ctx.chat.getSafeSettings());
    const aliases: Record<string, import("../ports/agent/types.js").SafeSettingKey> = {
      autoCompact: "autoCompact",
      "auto-compact": "autoCompact",
      autoRetry: "autoRetry",
      "auto-retry": "autoRetry",
      blockImages: "blockImages",
      "block-images": "blockImages",
      enableSkillCommands: "enableSkillCommands",
      "enable-skill-commands": "enableSkillCommands",
    };
    const key = aliases[args[0] ?? ""];
    if (!key) throw new Error("不支持的设置项。发送 /settings 查看安全白名单。");
    const value = (args[1] ?? "").toLowerCase();
    if (value !== "on" && value !== "off") throw new Error(`用法：/settings ${args[0]} <on|off>`);
    return {
      ...this.settingsResult(await ctx.chat.setSafeSetting(key, value === "on")),
      title: "设置已更新",
    };
  }

  private modelScopeResult(scope: Awaited<ReturnType<UserAgentRuntime["getModelScope"]>>, page = 1): CommandResult {
    const enabledCount = scope.models.filter((model) => model.enabled).length;
    const pageSize = 100;
    const pageCount = Math.max(1, Math.ceil(scope.models.length / pageSize));
    const currentPage = Math.min(Math.max(1, page), pageCount);
    const pageModels = scope.models.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const lines = scope.models.map((model, index) =>
      `${String(index + 1).padStart(2, "0")}. ${model.enabled ? "✓" : "○"} ${modelValue(model)}${model.current ? " · 当前" : ""}`,
    );
    const footerActions: ActionButton[] = [
      ...(currentPage > 1 ? [{ label: "上一页", action: "models.scope.toggle", value: `__page__:${currentPage - 1}`, style: "default" as const }] : []),
      ...(currentPage < pageCount ? [{ label: "下一页", action: "models.scope.toggle", value: `__page__:${currentPage + 1}`, style: "default" as const }] : []),
      { label: "保存当前选择", action: "models.scope.toggle", value: "__save__", style: "primary" },
      { label: "恢复全部模型", action: "models.scope.toggle", value: "__reset_save__", style: "default" },
    ];
    return {
      title: "常用模型筛选",
      text: [
        scope.allEnabled ? `已启用全部 ${scope.models.length} 个模型。` : `已启用 ${enabledCount}/${scope.models.length} 个模型。`,
        ...(pageCount > 1 ? [`第 ${currentPage}/${pageCount} 页。`] : []),
        "在下拉框中选择模型可即时切换启用状态，调整完成后点击下方「保存当前选择」。",
        ...(scope.diagnostics.length > 0 ? [`配置提示：${scope.diagnostics.join("；")}`] : []),
      ].join("\n"),
      fallbackText: [
        scope.allEnabled ? `已启用全部 ${scope.models.length} 个模型。` : `已启用 ${enabledCount}/${scope.models.length} 个模型。`,
        ...lines,
        "",
        "切换：/scoped-models toggle <序号|provider/modelId>",
        "保存：/scoped-models save",
        "恢复全部并保存：/scoped-models reset --save",
      ].join("\n"),
      interaction: {
        type: "picker",
        action: "models.scope.toggle",
        placeholder: "选择模型切换启用状态",
        options: pageModels.map((model, index) => ({
          label: `${model.enabled ? "✓" : "○"} ${String((currentPage - 1) * pageSize + index + 1).padStart(2, "0")} · [${model.provider}] ${model.name || model.id}`,
          value: modelValue(model),
        })),
        actions: footerActions,
      },
    };
  }

  private async handleScopedModelsCommand(ctx: CommandContext): Promise<CommandResult> {
    const [subcommand = "list", ...rest] = ctx.args.trim().split(/\s+/).filter(Boolean);
    if (subcommand === "list") return this.modelScopeResult(await ctx.chat.getModelScope());
    if (subcommand === "page") {
      const page = Number(rest[0]);
      if (!Number.isInteger(page) || page < 1) throw new Error("页码无效。");
      return this.modelScopeResult(await ctx.chat.getModelScope(), page);
    }
    if (subcommand === "save") {
      const scope = await ctx.chat.saveModelScope();
      return { ...this.modelScopeResult(scope), title: "常用模型筛选已保存" };
    }
    if (subcommand === "reset") {
      const persist = rest.includes("--save");
      const scope = await ctx.chat.resetModelScope(persist);
      return {
        ...this.modelScopeResult(scope),
        title: persist ? "已恢复并保存全部模型" : "当前会话已恢复全部模型",
      };
    }
    if (subcommand === "toggle") {
      const reference = rest.join(" ");
      if (!reference) throw new Error("用法：/scoped-models toggle <序号|provider/modelId>");
      const scope = await ctx.chat.getModelScope();
      const selected = /^\d+$/.test(reference)
        ? scope.models[Number(reference) - 1]
        : scope.models.find((model) => modelValue(model) === reference);
      if (!selected) throw new Error(`模型不存在或序号超出范围：${reference}`);
      return this.modelScopeResult(await ctx.chat.toggleScopedModel(selected.provider, selected.id));
    }
    throw new Error("用法：/scoped-models [toggle <模型>|save|reset [--save]]");
  }

  private async handleProviderAuth(
    ctx: CommandContext,
    providerValue: string,
    resultOptions?: { title: string; prefix: string[] },
  ): Promise<CommandResult> {
    const providerRef = providerValue.trim().toLowerCase();
    const methods = await ctx.chat.listLoginMethods();
    if (!providerRef) {
      const providers = new Map<string, typeof methods>();
      for (const method of methods) {
        providers.set(method.providerId, [...(providers.get(method.providerId) ?? []), method]);
      }
      return {
        title: "供应商认证",
        text: "请选择要认证的供应商。OAuth 可直接继续；API Key 不通过普通聊天收集。",
        fallbackText: [
          "可配置认证的供应商（发送 /provider auth <provider>）：",
          ...[...providers.entries()].map(([id, items]) =>
            `- ${id} — ${items[0]?.providerName ?? id} — ${items.map((item) => item.type === "oauth" ? "OAuth" : "API Key").join("/")}`,
          ),
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "provider.auth.select",
          placeholder: "选择供应商",
          options: [...providers.entries()].map(([id, items]) => ({
            label: `${items[0]?.providerName ?? id} · ${items.map((item) => item.type === "oauth" ? "OAuth" : "API Key").join("/")}`,
            value: id,
          })),
        },
      };
    }
    const selected = methods.filter((item) =>
      item.providerId.toLowerCase() === providerRef || item.providerName.toLowerCase() === providerRef,
    );
    if (selected.length === 0) throw new Error(`找不到可登录的供应商：${providerRef}`);
    const oauth = selected.find((item) => item.type === "oauth");
    const apiKey = selected.find((item) => item.type === "api_key" && item.interactive);
    const method = oauth ?? apiKey;
    if (!method) {
      return {
        title: `${selected[0]!.providerName} 登录`,
        text: "该供应商的认证由环境变量、云凭据或外部配置提供，pi 没有可交互执行的登录步骤。",
      };
    }
    if (method.type === "oauth" && !ctx.requestContext?.onProgress) {
      return {
        title: `${method.providerName} OAuth 登录`,
        text: "当前渠道不能安全展示认证进度，请使用可信 CLI 完成供应商认证。",
      };
    }
    if (method.type === "api_key" && !ctx.requestContext?.requestSecret) {
      return {
        title: `${method.providerName} API Key 登录`,
        text: "当前渠道没有独立的秘密输入能力。请使用可信 CLI，且不要在普通消息中发送 API Key。",
      };
    }
    const formatEvent = (event: BackendAuthEvent): string => {
      if (event.type === "auth_url") return [event.instructions, `授权地址：${event.url}`].filter(Boolean).join("\n");
      if (event.type === "device_code") return [`设备码：${event.userCode}`, `打开：${event.verificationUri}`].join("\n");
      if (event.type === "info") return [event.message, ...(event.links ?? []).map((link) => `${link.label ?? "链接"}：${link.url}`)].join("\n");
      return event.message;
    };
    const prompt = (request: Parameters<typeof requestAuthenticationInput>[0]): Promise<string> =>
      requestAuthenticationInput(request, method, ctx.requestContext);
    let loggedIn;
    try {
      loggedIn = await ctx.chat.login(method.providerId, method.type, prompt, async (event) => {
        await ctx.requestContext?.onProgress?.({
          text: formatEvent(event),
          status: { state: "processing", label: "等待认证" },
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/取消|超时|独立的秘密输入|多项选择|额外文本|手动授权码/.test(message)) throw error;
      throw new Error("认证配置失败，请检查输入是否有效后重试。");
    }
    return {
      title: resultOptions?.title ?? "供应商认证成功",
      text: [...(resultOptions?.prefix ?? []), `已完成 \`${loggedIn.providerName}\` 认证，可点击下方按钮直接选择模型。`].join("\n"),
      fallbackText: [...(resultOptions?.prefix ?? []), `已完成 ${loggedIn.providerName} 认证，可使用 /model 选择模型。`].join("\n"),
      interaction: {
        type: "actions",
        buttons: [
          { label: "选择模型", action: "model.picker", value: "open", style: "primary" },
        ],
      },
    };
  }

  private async handleProviderLogout(ctx: CommandContext, providerValue: string): Promise<CommandResult> {
    const args = providerValue.trim().split(/\s+/).filter(Boolean);
    const confirmed = args.at(-1) === "--confirm";
    const providerId = confirmed ? args[0] : args[0];
    const credentials = await ctx.chat.listStoredCredentials();
    if (credentials.length === 0) {
      return {
        title: "退出登录",
        text: "没有由供应商认证流程保存的用户凭据。环境变量和 models.json 中的认证配置不会被删除。",
      };
    }
    if (!providerId) {
      return {
        title: "选择要退出的供应商",
        text: "请选择已保存用户凭据的供应商。",
        fallbackText: [
          "已保存凭据（发送 /provider logout <provider> 后确认）：",
          ...credentials.map((item, index) => `${index + 1}. ${item.providerId} — ${item.providerName} — ${item.type === "oauth" ? "OAuth" : "API Key"}`),
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "provider.logout.select",
          placeholder: "选择供应商",
          options: credentials.map((item) => ({
            label: `${item.providerName} · ${item.type === "oauth" ? "OAuth" : "API Key"}`,
            value: item.providerId,
          })),
        },
      };
    }
    const selected = credentials.find((item, index) =>
      item.providerId === providerId || (/^\d+$/.test(providerId) && index === Number(providerId) - 1),
    );
    if (!selected) throw new Error(`没有已保存的供应商用户凭据：${providerId}`);
    if (!confirmed) {
      return {
        title: "确认退出登录",
        text: [
          `供应商：${selected.providerName}（${selected.providerId}）`,
          selected.type === "oauth" ? "将删除已保存的 OAuth 凭据。" : "将删除已保存的 API Key。",
          "环境变量和 models.json 中的配置不会改变。",
        ].join("\n"),
        fallbackText: [
          `确认退出 ${selected.providerName}：`,
          `发送 /provider logout ${selected.providerId} --confirm`,
          "环境变量和 models.json 中的配置不会改变。",
        ].join("\n"),
        interaction: {
          type: "confirmation",
          confirmAction: "provider.logout.confirm",
          cancelAction: "provider.logout.cancel",
          token: selected.providerId,
          confirmLabel: "确认退出",
          cancelLabel: "取消",
          confirmTitle: "确认退出登录",
          confirmText: `确认删除已保存的 ${selected.providerName} 用户凭据？`,
        },
      };
    }
    const removed = await ctx.chat.logout(selected.providerId);
    return {
      title: "已退出登录",
      text: removed.type === "oauth"
        ? `已删除 ${removed.providerName} 的 OAuth 凭据。`
        : `已删除 ${removed.providerName} 保存的 API Key。环境变量和 models.json 中的配置未改变。`,
    };
  }

  private async handleThinkingCommand(ctx: CommandContext): Promise<CommandResult> {
    const rawArgs = ctx.args.trim().split(/\s+/).filter(Boolean);
    const persist = rawArgs.includes("--default");
    const argText = rawArgs.filter((item) => item !== "--default").join(" ");
    const current = await ctx.chat.getThinking();
    if (!current.supported || current.available.length === 0) {
      return {
        title: "思考等级",
        text: `当前模型 ${modelValue(current.model)} 不支持可调思考等级。`,
      };
    }

    const arg = argText.toLowerCase();
    if (arg) {
      const alias: Record<string, string> = {
        "关闭": "off", "最小": "minimal", "低": "low", "中": "medium",
        "高": "high", "超高": "xhigh", "最大": "max",
      };
      const requested = alias[arg] ?? arg;
      const selected = /^\d+$/.test(requested)
        ? current.available[Number(requested) - 1]
        : current.available.find((level) => level === requested);
      if (!selected) {
        return {
          title: "思考等级无效",
          text: `当前模型可用：${current.available.map(thinkingLabel).join("、")}`,
        };
      }
      const changed = await ctx.chat.setThinking(selected, persist);
      return {
        title: "思考等级已切换",
        text: [
          `当前等级：${thinkingLabel(changed.current)}`,
          `当前模型：\`${modelValue(changed.model)}\``,
          persist
            ? "已保存为个人默认思考等级。"
            : "仅本次会话生效，点击下方按钮可设为个人默认。",
        ].join("\n"),
        fallbackText: [
          `当前等级：${thinkingLabel(changed.current)}`,
          `当前模型：${modelValue(changed.model)}`,
          persist
            ? "已保存为个人默认思考等级。"
            : `仅当前会话生效（设为个人默认请发 /thinking ${changed.current} --default）。`,
        ].join("\n"),
        ...(!persist
          ? {
              interaction: {
                type: "actions" as const,
                buttons: [
                  {
                    label: "设为个人默认",
                    action: "thinking.select.default",
                    value: changed.current,
                    style: "primary" as const,
                  },
                  {
                    label: "重新选择",
                    action: "thinking.picker",
                    value: "open",
                    style: "default" as const,
                  },
                ],
              },
            }
          : {}),
      };
    }

    return {
      title: "思考等级",
      text: [
        `当前模型：\`${modelValue(current.model)}\``,
        `当前等级：${thinkingLabel(current.current)}`,
        persist
          ? "请选择下方等级并保存为个人默认值。"
          : "请选择下方等级（仅本次会话生效）。",
      ].join("\n"),
      fallbackText: [
        `当前模型：${modelValue(current.model)}`,
        `当前等级：${thinkingLabel(current.current)}`,
        "",
        "可用等级（发送 `/thinking 等级` 切换）：",
        ...current.available.map((level, index) =>
          `${index + 1}. ${level === current.current ? "* " : "  "}${thinkingLabel(level)}`,
        ),
      ].join("\n"),
      interaction: {
        type: "picker",
        action: persist ? "thinking.select.default" : "thinking.select",
        placeholder: "选择思考等级",
        selectedValue: current.current,
        options: current.available.map((level, index) => ({
          label: `${String(index + 1).padStart(2, "0")} · ${thinkingLabel(level)}`,
          value: level,
        })),
      },
    };
  }

  private async handleForkCommand(ctx: CommandContext): Promise<CommandResult> {
    const points = await ctx.chat.listForkPoints();
    if (points.length === 0) {
      return { title: "分叉会话", text: "当前会话没有可用于分叉的用户消息。" };
    }

    const arg = ctx.args.trim();
    if (arg) {
      const selected = /^\d+$/.test(arg)
        ? points[Number(arg) - 1]
        : points.find((point) => point.entryId === arg || point.entryId.startsWith(arg));
      if (!selected) throw new Error(`分叉位置不存在或序号超出范围: ${arg}`);
      const forked = await ctx.chat.forkSession(selected.entryId);
      return {
        title: "会话已分叉",
        text: [
          `分叉位置：${selected.text.replace(/\s+/g, " ").trim().slice(0, 120)}`,
          `新会话 ID：${forked.id}`,
          `模型：${modelValue(forked.model)}`,
          ...(forked.selectedText
            ? ["", "待编辑消息：", forked.selectedText]
            : []),
        ].join("\n"),
      };
    }

    const lines = points.map((point, index) =>
      `${String(index + 1).padStart(2, " ")}. ${point.text.replace(/\s+/g, " ").trim().slice(0, 100)}`,
    );
    return {
      title: "从历史消息分叉",
      text: "选择要从哪条历史用户消息之前创建独立新会话。",
      fallbackText: ["可分叉位置（发送 `/fork 序号`）：", ...lines].join("\n"),
      interaction: {
        type: "picker",
        action: "session.fork",
        placeholder: "选择分叉起点",
        options: points.map((point, index) => ({
          label: `${String(index + 1).padStart(2, "0")} · ${point.text.replace(/\s+/g, " ").trim().slice(0, 88)}`,
          value: point.entryId,
        })),
      },
    };
  }

  private async handleTreeCommand(ctx: CommandContext): Promise<CommandResult> {
    const points = await ctx.chat.listTreePoints();
    if (points.length === 0) {
      return { title: "对话历史节点", text: "当前会话还没有可切换的历史节点。" };
    }

    const arg = ctx.args.trim();
    if (arg) {
      const [reference, mode = "ask"] = arg.split(/\s+/, 2);
      const selected = /^\d+$/.test(reference)
        ? points[Number(reference) - 1]
        : points.find((point) => point.entryId === reference || point.entryId.startsWith(reference));
      if (!selected) throw new Error(`对话节点不存在或序号超出范围: ${reference}`);
      if (selected.current) return { title: "对话历史节点", text: "当前已经位于该节点。" };
      if (mode === "ask") {
        const skipPrompt = await ctx.chat.getBranchSummarySkipPrompt();
        if (!skipPrompt) {
          return {
            title: "确认切换对话节点",
            text: `目标节点：${selected.label}\n请选择是否为被离开的当前分支生成摘要。`,
            fallbackText: [
              `目标节点：${selected.label}`,
              `发送 \`/tree ${selected.entryId} no-summary\` 直接切换。`,
              `发送 \`/tree ${selected.entryId} summarize\` 生成分支摘要后切换。`,
              `发送 \`/tree ${selected.entryId} summarize <自定义指令>\` 使用自定义摘要要求。`,
            ].join("\n"),
            interaction: {
              type: "actions",
              buttons: [
                {
                  label: "生成摘要后切换",
                  action: "session.tree.confirm",
                  value: `${selected.entryId}|summarize`,
                  style: "primary",
                },
                {
                  label: "不生成摘要，直接切换",
                  action: "session.tree.confirm",
                  value: `${selected.entryId}|no-summary`,
                  style: "default",
                },
              ],
            },
          };
        }
      }
      if (mode !== "ask" && mode !== "no-summary" && mode !== "summarize") {
        throw new Error("用法：/tree <序号|entryId> [no-summary|summarize [自定义指令]]");
      }
      const summarize = mode === "summarize";
      if (summarize) {
        await ctx.requestContext?.onProgress?.({
          text: "正在生成分支摘要并切换对话节点…",
          status: { state: "processing", label: "处理中" },
        }).catch(() => undefined);
      }
      const customInstructions = summarize ? arg.split(/\s+/).slice(2).join(" ").trim() || undefined : undefined;
      const navigated = await ctx.chat.navigateTree(selected.entryId, {
        summarize,
        customInstructions,
      });
      return {
        title: "已切换对话节点",
        text: [
          `- 当前节点：${selected.label}`,
          `- 分支摘要：${summarize ? customInstructions ? "已按自定义指令生成" : "已生成" : "未生成"}`,
          `- 模型：\`${modelValue(navigated.model)}\``,
          `- 上下文：${contextValue(navigated.context)}`,
          ...(navigated.editorText ? ["", "待编辑消息：", navigated.editorText] : []),
        ].join("\n"),
      };
    }

    const lines = points.map((point, index) =>
      `${String(index + 1).padStart(2, " ")}. ${point.current ? "* " : "  "}${"  ".repeat(point.depth)}${point.label}`,
    );
    const current = points.find((point) => point.current);
    return {
      title: "对话历史节点",
      text: [
        current ? `当前位置：${current.label}` : "当前节点未找到。",
        "选择下方任意节点可切回当时进度继续对话，原分支仍会保留。",
      ].join("\n"),
      fallbackText: ["对话历史节点（发送 `/tree 序号` 切换）：", ...lines].join("\n"),
      interaction: {
        type: "picker",
        action: "session.tree",
        placeholder: "选择要切回的对话节点",
        selectedValue: current?.entryId,
        options: points.map((point, index) => ({
          label: `${String(index + 1).padStart(2, "0")} · ${"· ".repeat(Math.min(point.depth, 5))}${point.label}`,
          value: point.entryId,
        })),
      },
    };
  }

  private async handleExportCommand(ctx: CommandContext): Promise<CommandResult> {
    const arg = ctx.args.trim();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outputPath = arg || `exports/session-${timestamp}.html`;
    const format = outputPath.toLowerCase().endsWith(".jsonl") ? "jsonl" : "html";
    const result = await ctx.chat.exportSession(outputPath, format);
    let proposal: Awaited<ReturnType<FileDeliveryService["propose"]>> | undefined;
    if (this.fileDelivery) {
      try {
        proposal = await this.fileDelivery.propose(ctx.user.userId, result.relativePath);
      } catch {
        // 文件超大小上限等情况自动降级为仅保留工作区路径提示
      }
    }
    return {
      title: "会话已导出",
      text: [
        `- 文件：\`${result.relativePath}\``,
        `- 格式：\`${result.format.toUpperCase()}\``,
        proposal
          ? `- 大小：${fileSize(proposal.size)}（可点击下方按钮发送到当前聊天）`
          : `如需发送，可直接告诉助手“把 ${result.relativePath} 发给我”。`,
      ].join("\n"),
      fallbackText: [
        `会话已导出：${result.relativePath} (${result.format.toUpperCase()})`,
        `如需发送，请告诉助手“把 ${result.relativePath} 发给我”。`,
      ].join("\n"),
      ...(proposal
        ? {
            interaction: {
              type: "confirmation" as const,
              confirmAction: "file.delivery.confirm",
              cancelAction: "file.delivery.cancel",
              token: proposal.token,
              confirmLabel: "发送到聊天",
              cancelLabel: "暂不发送",
              confirmTitle: "确认发送导出文件",
              confirmText: `确认将 ${result.relativePath} 发送到当前会话？`,
            },
          }
        : {}),
    };
  }

  private pruneExpiredImports(): void {
    const now = Date.now();
    for (const [token, item] of this.pendingImports) {
      if (item.expiresAt <= now) this.pendingImports.delete(token);
    }
  }

  private createPendingImport(userId: string, relativePath: string): string {
    this.pruneExpiredImports();
    const token = `imp_${randomUUID().slice(0, 12)}`;
    this.pendingImports.set(token, { userId, relativePath, expiresAt: Date.now() + IMPORT_CONFIRM_TTL_MS });
    return token;
  }

  cancelPendingImport(userId: string, token: string): boolean {
    this.pruneExpiredImports();
    const pending = this.pendingImports.get(token);
    if (!pending || pending.userId !== userId) return false;
    return this.pendingImports.delete(token);
  }

  async confirmPendingImport(
    user: UserRecord,
    token: string,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    this.pruneExpiredImports();
    const pending = this.pendingImports.get(token);
    if (!pending || pending.userId !== user.userId) {
      return { title: "导入会话", text: "导入确认请求不存在或已过期，请重新发送 `/import <路径.jsonl>`。" };
    }
    this.pendingImports.delete(token);
    return this.execute(user, `/import ${pending.relativePath} --confirm`, undefined, conversationScope, preferredDefaultModel);
  }

  private async handleImportCommand(ctx: CommandContext): Promise<CommandResult> {
    const args = ctx.args.trim().split(/\s+/).filter(Boolean);
    const confirmed = args.at(-1) === "--confirm";
    const relativePath = confirmed ? args.slice(0, -1).join(" ") : args.join(" ");
    if (!relativePath) throw new Error("用法：/import <工作区相对路径.jsonl> [--confirm]");
    if (!relativePath.toLowerCase().endsWith(".jsonl")) {
      throw new Error("只能导入 .jsonl 会话文件。");
    }
    const input = await ctx.userSpace.readWorkspaceFile(ctx.user.userId, relativePath);
    if (!confirmed) {
      const token = this.createPendingImport(ctx.user.userId, input.relativePath);
      return {
        title: "确认导入会话",
        text: [
          `- 文件：\`${input.relativePath}\``,
          `- 大小：${fileSize(input.size)}`,
          "导入会替换当前活动会话，请确认是否继续。",
        ].join("\n"),
        fallbackText: [
          `确认导入会话：${input.relativePath} (${fileSize(input.size)})`,
          "导入会替换当前活动会话。确认后发送：",
          `/import ${input.relativePath} --confirm`,
        ].join("\n"),
        interaction: {
          type: "confirmation",
          confirmAction: "session.import.confirm",
          cancelAction: "session.import.cancel",
          token,
          confirmLabel: "确认导入",
          cancelLabel: "取消",
          confirmTitle: "确认导入会话",
          confirmText: `导入 ${input.relativePath} 将替换当前活动会话，确认继续？`,
        },
      };
    }
    const imported = await ctx.chat.importSession(input.relativePath);
    return {
      title: "会话已导入",
      text: [
        `- 会话 ID：\`${imported.id}\``,
        `- 模型：\`${modelValue(imported.model)}\``,
        `- 上下文：${contextValue(imported.context)}`,
      ].join("\n"),
    };
  }

  private async handleResumeCommand(ctx: CommandContext): Promise<CommandResult> {
    const sessions = await ctx.chat.listSessions();
    if (sessions.length === 0) {
      return { title: "历史会话", text: "当前没有可恢复的历史会话。" };
    }

    const arg = ctx.args.trim();
    if (arg) {
      const selected = /^\d+$/.test(arg)
        ? sessions[Number(arg) - 1]
        : sessions.find((session) => session.id === arg || session.id.startsWith(arg));
      if (!selected) throw new Error(`会话不存在或序号超出范围: ${arg}`);
      const resumed = await ctx.chat.resumeSession(selected.id);
      return {
        title: "会话已恢复",
        text: [
          `- 会话：${sessionTitle(selected)}`,
          `- 会话 ID：\`${resumed.id}\``,
          `- 模型：\`${modelValue(resumed.model)}\``,
          `- 上下文：${contextValue(resumed.context)}`,
        ].join("\n"),
      };
    }

    const lines = sessions.map((session, index) =>
      `${String(index + 1).padStart(2, " ")}. ${session.current ? "* " : "  "}${sessionTitle(session)} — ${localDate(session.modified)} — ${session.messageCount} 条消息`,
    );
    const current = sessions.find((session) => session.current);
    return {
      title: "恢复历史会话",
      text: [
        current ? `当前会话：${sessionTitle(current)}` : "当前会话尚未写入消息。",
        "请选择下方会话进行恢复。",
      ].join("\n"),
      fallbackText: [
        "历史会话（发送 `/resume 序号` 恢复）：",
        ...lines,
      ].join("\n"),
      interaction: {
        type: "picker",
        action: "session.select",
        placeholder: "选择要恢复的历史会话",
        selectedValue: current?.id,
        options: sessions.map((session, index) => ({
          label: `${String(index + 1).padStart(2, "0")} · ${sessionTitle(session)} · ${localDate(session.modified)}`,
          value: session.id,
        })),
      },
    };
  }

  private async handleModelCommand(ctx: CommandContext): Promise<CommandResult> {
    const rawModels = await ctx.chat.listModels();
    if (rawModels.length === 0) {
      return {
        title: "模型选择",
        text: "当前没有可用模型。请联系管理员配置全局模型与凭据，或使用 /provider 添加并认证个人供应商。",
      };
    }

    const models = sortModelsForDisplay(rawModels);
    const rawArgs = ctx.args.trim().split(/\s+/).filter(Boolean);
    const persist = rawArgs.includes("--default");
    const arg = rawArgs.filter((item) => item !== "--default").join(" ");
    let displayModels = models;
    let filterKeyword: string | undefined;

    if (arg && arg !== "list" && arg !== "current") {
      let selected: ModelInfo | undefined;
      if (/^\d+$/.test(arg)) {
        selected = models[Number(arg) - 1];
        if (!selected) throw new Error(`模型序号超出范围: ${arg}`);
      } else {
        const normalized = arg.toLowerCase();
        const canonical = models.filter(
          (model) => modelValue(model).toLowerCase() === normalized,
        );
        const byId = models.filter((model) => model.id.toLowerCase() === normalized);
        if (canonical.length === 1) {
          selected = canonical[0];
        } else if (canonical.length === 0 && byId.length === 1) {
          selected = byId[0];
        } else {
          const matched = filterModelsByQuery(models, arg);
          if (matched.length === 1) {
            selected = matched[0];
          } else if (matched.length > 1) {
            displayModels = matched;
            filterKeyword = arg;
          } else {
            throw new Error(`未找到匹配 “${arg}” 的模型。请发送 /model 查看可用模型。`);
          }
        }
      }

      if (selected) {
        if (!selected.current || persist) {
          selected = await ctx.chat.switchModel(selected.provider, selected.id, persist);
        }
        return {
          title: "模型已切换",
          text: [
            `当前模型：\`${modelValue(selected)}\``,
            selected.name && selected.name !== selected.id ? selected.name : undefined,
            persist
              ? "已保存为个人默认模型。"
              : "仅本次会话生效，点击下方按钮可设为个人默认。",
          ].filter(Boolean).join("\n"),
          fallbackText: [
            `当前模型：${modelValue(selected)}`,
            selected.name && selected.name !== selected.id ? selected.name : undefined,
            persist
              ? "已保存为个人默认模型。"
              : `仅当前会话生效（设为个人默认请发 /model ${modelValue(selected)} --default）。`,
          ].filter(Boolean).join("\n"),
          ...(!persist
            ? {
                interaction: {
                  type: "actions" as const,
                  buttons: [
                    {
                      label: "设为个人默认",
                      action: "model.select.default",
                      value: modelValue(selected),
                      style: "primary" as const,
                    },
                    {
                      label: "再换一个模型",
                      action: "model.picker",
                      value: "open",
                      style: "default" as const,
                    },
                  ],
                },
              }
            : {}),
        };
      }
    }

    const current = models.find((m) => m.current) ?? models[0]!;
    const selectedInDisplay = displayModels.find((m) => m.current);
    const lines = displayModels.map(
      (model, index) =>
        `${String(index + 1).padStart(2, " ")}. ${model.current ? "* " : "  "}${modelValue(model)}${model.name && model.name !== model.id ? ` — ${model.name}` : ""}`,
    );
    const overflowHint = displayModels.length > 100
      ? `共 ${displayModels.length} 个模型，下拉框展示前 100 个；可发送 \`/model <关键词>\` 快速筛选。`
      : undefined;
    return {
      title: filterKeyword ? `模型选择（筛选：${filterKeyword}）` : "模型选择",
      text: [
        `当前模型：\`${modelValue(current)}\``,
        filterKeyword ? `匹配到 ${displayModels.length} 个模型：` : undefined,
        persist
          ? "请选择下方模型并保存为个人默认模型。"
          : "请选择下方模型（仅本次会话生效；也可发 `/model <关键词>` 筛选）。",
        overflowHint,
      ].filter(Boolean).join("\n"),
      fallbackText: [
        `当前模型：${modelValue(current)}`,
        "",
        filterKeyword
          ? `匹配 “${filterKeyword}” 的模型（共 ${displayModels.length} 个）：`
          : "可用模型（发送 `/model 序号` 或 `/model <关键词>` 切换）：",
        ...lines,
      ].join("\n"),
      interaction: {
        type: "picker",
        action: persist ? "model.select.default" : "model.select",
        placeholder: filterKeyword ? `从 ${displayModels.length} 个匹配模型中选择` : "选择要使用的模型",
        selectedValue: selectedInDisplay ? modelValue(selectedInDisplay) : undefined,
        options: displayModels.map((model, index) => ({
          label: `${String(index + 1).padStart(2, "0")} · [${model.provider}] ${model.name || model.id}`,
          value: modelValue(model),
        })),
      },
    };
  }

  async execute(
    user: UserRecord,
    text: string,
    requestContext?: PlatformRequestContext,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
    ephemeral?: boolean,
  ): Promise<CommandResult> {
    const trimmed = text.trim();
    if (!this.isCommand(trimmed)) throw new Error("not a command");
    const body = trimmed.slice(1);
    const spaceIdx = body.indexOf(" ");
    const rawName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const rawArgs = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1).trim();
    const alias = COMMAND_ALIASES[rawName];
    const name = alias ? alias.command : rawName;
    const args = alias ? [alias.prefixArgs, rawArgs].filter(Boolean).join(" ") : rawArgs;

    const def = this.commands.get(name);
    if (!def) {
      return {
        title: "未知命令",
        text: `未知命令 /${rawName}。发送 /help 查看可用命令。`,
      };
    }
    if (!this.supportsCommand(name)) {
      return {
        title: "能力不支持",
        text: `当前 Agent Backend（${this.chat.id}）不支持 /${rawName}。`,
      };
    }
    const runtime = await this.chat.openUserRuntime({
      userId: user.userId,
      workspaceDir: this.userSpace.workspace(user.userId),
      agentDir: this.userSpace.agentDir(user.userId),
      conversationScope,
      preferredDefaultModel,
      ephemeral,
    });
    return def.run({ user, args, chat: runtime, userSpace: this.userSpace, requestContext });
  }
}
