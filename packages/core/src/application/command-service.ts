/**
 * CommandService：命令解析与执行。
 *
 * 核心返回结构化结果；飞书将 picker 渲染为原生下拉卡片，CLI 则使用文本。
 */
import { randomUUID } from "node:crypto";
import type {
  ActionButton,
  ConversationScope,
  ItemListEntry,
  OutgoingMessage,
  PlatformRequestContext,
  ToggleOption,
} from "../ports/platform/types.js";
import type { AgentBackend, UserAgentRuntime } from "../ports/agent/agent-backend.js";
import type { BackendAuthEvent, ModelInfo, ModelScopeInfo } from "../ports/agent/types.js";
import type { GlobalModelCatalog } from "../ports/administration/model-catalog.js";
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
  conversationScope?: ConversationScope;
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
function sortModelsForDisplay<T extends Pick<ModelInfo, "id">>(models: readonly T[]): T[] {
  const chat: T[] = [];
  const other: T[] = [];
  for (const model of models) {
    if (NON_CHAT_MODEL_RE.test(model.id)) other.push(model);
    else chat.push(model);
  }
  return [...chat, ...other];
}

function filterModelsByQuery<T extends Pick<ModelInfo, "provider" | "id" | "name">>(models: readonly T[], query: string): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...models];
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
const SCOPED_FILTER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_ENTRIES = 1_000;

function resolveByIndexOrPrefix<T>(
  items: readonly T[],
  reference: string,
  getId: (item: T) => string,
  label: string,
): T {
  if (/^\d+$/.test(reference)) {
    const idx = Number(reference) - 1;
    const item = items[idx];
    if (!item) throw new Error(`${label}序号超出范围: ${reference}`);
    return item;
  }
  const exact = items.find((item) => getId(item) === reference);
  if (exact) return exact;
  const prefixed = items.filter((item) => getId(item).startsWith(reference));
  if (prefixed.length === 1) return prefixed[0]!;
  if (prefixed.length > 1) {
    throw new Error(`${label}前缀 “${reference}” 匹配到 ${prefixed.length} 项，请提供更完整的 ID 或使用序号。`);
  }
  throw new Error(`${label}不存在或序号超出范围: ${reference}`);
}

/** 为面向用户的 /help 卡片提炼单行资源简介，避免把长段 AI 触发指令整段塞进命令列表。 */
function summarizeResourceDescription(
  description: string | undefined,
  kind: "skill" | "prompt" | "extension",
): string {
  const fallback = kind === "skill" ? "pi 技能" : kind === "prompt" ? "提示模板" : "扩展命令";
  const cleaned = (description ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  const firstSentence = cleaned.split(/[。\n]|(?:\.\s+)/)[0]?.trim() || cleaned;
  return firstSentence.length > 42 ? `${firstSentence.slice(0, 41)}…` : firstSentence;
}

export class CommandService {
  private commands = new Map<string, CommandDef>();
  private readonly pendingImports = new Map<string, { userId: string; relativePath: string; expiresAt: number }>();
  private readonly scopedVisibleViews = new Map<string, { visibleIds: Set<string>; expiresAt: number }>();

  constructor(
    private readonly chat: AgentBackend,
    private readonly userSpace: UserSpace,
    private readonly provider: ProviderManagement,
    private readonly fileDelivery?: FileDeliveryService,
    private readonly globalModels?: GlobalModelCatalog,
  ) {
    this.register({
      name: "help",
      description: "显示可用命令",
      usage: "/help",
      group: "common",
      run: async (ctx) => {
        const visibleCommands = [...this.commands.values()].filter((command) => this.supportsCommand(command.name));
        const groups: Array<{ key: CommandDef["group"]; label: string }> = [
          { key: "common", label: "对话" },
          { key: "model", label: "模型与配置" },
          { key: "advanced", label: "进阶与终端" },
        ];
        const richSections: string[] = [];
        const plainSections: string[] = ["可用命令："];
        for (const group of groups) {
          const items = visibleCommands.filter((command) => command.group === group.key);
          const groupLines = items.map((command) => `- \`/${command.name}\` ${command.description}`);
          const plainLines = items.map((command) => `  ${command.usage.padEnd(32)} ${command.description}`);
          if (group.key === "advanced" && this.chat.capabilities.conversation.directShell) {
            groupLines.push("- `! / !!` 执行终端命令（`!!` 仅展示）");
            plainLines.push(
              "  !command                         执行命令并将输出加入当前上下文",
              "  !!command                        执行命令（仅查看输出，不进入模型上下文）",
            );
          }
          if (groupLines.length === 0) continue;
          richSections.push(`**${group.label}**`, ...groupLines, "");
          plainSections.push(`[${group.label}]`, ...plainLines);
        }
        if (ctx.user.isAdmin) {
          richSections.push("**管理员**", "- `/admin` 管理全局模型、用户与运行中会话", "");
          plainSections.push("[管理员]", "  /admin ...                       管理全局模型、用户与运行中会话");
        }
        let dynamic: Awaited<ReturnType<UserAgentRuntime["listResourceCommands"]>> = [];
        try {
          dynamic = await ctx.chat.listResourceCommands();
        } catch {
          // 静态帮助不依赖模型或凭据；runtime 不可创建时只省略动态 pi 资源命令。
        }
        const dynamicLines = dynamic.map((command) =>
          `- \`/${command.name}\` ${summarizeResourceDescription(command.description, command.kind)}`,
        );
        if (dynamicLines.length > 0) {
          richSections.push("**已加载资源**", ...dynamicLines);
          plainSections.push(
            "[已加载资源]",
            ...dynamic.map((command) => `  /${command.name}  ${summarizeResourceDescription(command.description, command.kind)}`),
          );
        }
        while (richSections.length > 0 && richSections[richSections.length - 1] === "") {
          richSections.pop();
        }
        richSections.push("", "---", "", "不清楚怎么操作？直接问我即可（如「怎么切模型」「怎么设定你的人格」「怎么发文件」）。");
        plainSections.push("", "提示：不清楚怎么操作时，直接用自然语言问我即可。");
        return {
          title: "全部命令",
          text: richSections.join("\n").trimEnd(),
          fallbackText: plainSections.join("\n"),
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
        try {
          const cloned = await ctx.chat.cloneSession();
          return {
            title: "会话已克隆",
            text: [
              `- 会话 ID：\`${cloned.id}\``,
              `- 模型：\`${modelValue(cloned.model)}\``,
              `- 上下文：${contextValue(cloned.context)}`,
            ].join("\n"),
          };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (/还没有可克隆的内容|尚未完成首轮对话|没有可用的?模型/.test(msg)) {
            return { title: "克隆会话", text: msg };
          }
          throw error;
        }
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
      description: "导出当前会话",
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
            text: result.estimatedTokensAfter !== undefined
              ? `${compactTokens(result.tokensBefore)} → ${compactTokens(result.estimatedTokensAfter)} tokens${savedPct !== undefined ? `（节省 ${savedPct}%）` : ""}`
              : `压缩前 ${compactTokens(result.tokensBefore)} tokens，摘要已写入当前会话。`,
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
          if (error instanceof Error) {
            if (
              error.message === "当前上下文较短，暂不需要压缩。" ||
              error.message === "当前会话没有可压缩的上下文。" ||
              error.message === "当前上下文已经压缩过，暂不需要重复压缩。"
            ) {
              return { title: "无需压缩", text: error.message };
            }
            if (error.message === "上下文压缩已取消。") {
              return { title: "压缩已取消", text: error.message };
            }
            if (/当前没有可用模型/.test(error.message)) {
              return { title: "无法压缩", text: error.message };
            }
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
        const cacheRatio = input > 0 && stats.tokens.cacheRead > 0
          ? `（缓存 ${Math.round((stats.tokens.cacheRead / input) * 100)}%）`
          : "";
        const breakdown = stats.usageBreakdown ?? [];
        const cacheWaste = stats.cacheWaste;
        const costExtra = [
          ...(breakdown.length > 1
            ? breakdown.map((item) => `  - \`${item.key}\`：\`$${item.cost.toFixed(3)}\`（${compactTokens(item.tokens)}）`)
            : []),
          ...((cacheWaste?.missedTokens ?? 0) > 0
            ? [`- 缓存重算：${cacheWaste!.missedCost >= 0.0001 ? `\`$${cacheWaste!.missedCost.toFixed(3)}\` · ` : ""}${compactTokens(cacheWaste!.missedTokens)} tokens（${cacheWaste!.missCount} 次）`]
            : []),
        ];
        const rows = [
          ...(stats.sessionName ? [`- 名称：${stats.sessionName}`] : []),
          ...(activeModelText ? [`- 模型：\`${activeModelText}\`${thinkingText ? ` · 思考 ${thinkingText}` : ""}`] : []),
          ...(stats.contextUsage ? [`- 上下文：${contextValue(stats.contextUsage)}`] : []),
          `- 消息：${stats.totalMessages} 条${stats.toolCalls > 0 ? ` · ${stats.toolCalls} 次工具` : ""}`,
          `- Token：输入 ${compactTokens(input)}${cacheRatio} · 输出 ${compactTokens(stats.tokens.output)}`,
          ...(stats.cost > 0 ? [`- 费用：\`$${stats.cost.toFixed(3)}\``] : []),
          ...costExtra,
        ];
        return {
          title: "当前会话",
          text: rows.join("\n"),
          fallbackText: [
            ...rows.map((line) => line.replaceAll("`", "")),
            `ID: ${stats.sessionId} · ${sessionFile(stats.sessionFile)}`,
          ].join("\n"),
          status: {
            state: "success",
            label: "会话信息",
            detail: `${stats.sessionId.slice(0, 8)} · ${sessionFile(stats.sessionFile)}`,
          },
        };
      },
    });

    const modelCommand = async (ctx: CommandContext): Promise<CommandResult> =>
      this.handleModelCommand(ctx);
    this.register({
      name: "model",
      description: "查看或切换模型",
      usage: "/model [序号|provider/modelId] [--default]",
      group: "model",
      run: modelCommand,
    });
    this.register({
      name: "thinking",
      description: "查看或切换思考等级",
      usage: "/thinking [等级] [--default]",
      group: "model",
      run: async (ctx) => this.handleThinkingCommand(ctx),
    });
    this.register({
      name: "settings",
      description: "查看或修改个人设置",
      usage: "/settings [设置项]",
      group: "model",
      run: async (ctx) => this.handleSettingsCommand(ctx),
    });
    this.register({
      name: "scoped-models",
      description: "筛选常用模型",
      usage: "/scoped-models [toggle|save|reset]",
      group: "model",
      run: async (ctx) => this.handleScopedModelsCommand(ctx),
    });
    this.register({
      name: "provider",
      description: "管理供应商与认证",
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

  private parseCommandInvocation(text: string): { rawName: string; name: string; args: string } {
    const body = text.trim().slice(1);
    const splitIdx = body.search(/\s/);
    const rawName = (splitIdx === -1 ? body : body.slice(0, splitIdx)).toLowerCase();
    const rawArgs = splitIdx === -1 ? "" : body.slice(splitIdx + 1).trim();
    const alias = COMMAND_ALIASES[rawName];
    const name = alias ? alias.command : rawName;
    const args = alias ? [alias.prefixArgs, rawArgs].filter(Boolean).join(" ") : rawArgs;
    return { rawName, name, args };
  }

  hasCommand(text: string): boolean {
    if (!this.isCommand(text)) return false;
    const { name } = this.parseCommandInvocation(text);
    return this.commands.has(name);
  }

  /** 判断内置命令在当前 AgentBackend 能力下是否实际可执行（用于避免对不支持命令空建 runtime）。 */
  canExecuteCommand(text: string): boolean {
    if (!this.isCommand(text)) return false;
    const { name } = this.parseCommandInvocation(text);
    return this.commands.has(name) && this.supportsCommand(name);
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

  private async buildProviderListResult(ctx: CommandContext, notice?: string): Promise<CommandResult> {
    const [configured, methods, credentials, globalList] = await Promise.all([
      this.provider.capabilities.list ? this.provider.list(ctx.user.userId) : Promise.resolve([]),
      ctx.chat.listLoginMethods(),
      ctx.chat.listStoredCredentials(),
      this.globalModels ? this.globalModels.listGlobalModels().catch(() => []) : Promise.resolve([]),
    ]);
    const isGroupScope = Boolean(ctx.conversationScope && ctx.conversationScope.kind !== "direct");
    const entries = new Map<
      string,
      {
        name: string;
        methods: string[];
        interactiveLogin: boolean;
        configured?: ProviderInfo;
        stored?: { type: "oauth" | "api_key" };
      }
    >();
    for (const method of methods) {
      const entry = entries.get(method.providerId) ?? {
        name: method.providerName,
        methods: [],
        interactiveLogin: false,
      };
      entry.methods.push(method.type === "oauth" ? "OAuth" : "API Key");
      if (method.type === "oauth" || method.interactive) entry.interactiveLogin = true;
      entries.set(method.providerId, entry);
    }
    for (const item of configured) {
      const entry = entries.get(item.id) ?? {
        name: item.name ?? item.id,
        methods: [],
        interactiveLogin: false,
      };
      entry.configured = item;
      entries.set(item.id, entry);
    }
    for (const credential of credentials) {
      const entry = entries.get(credential.providerId) ?? {
        name: credential.providerName,
        methods: [],
        interactiveLogin: false,
      };
      entry.stored = { type: credential.type };
      entries.set(credential.providerId, entry);
    }

    const sortedEntries = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b));
    const activeEntries = sortedEntries.filter(([, entry]) => Boolean(entry.configured || entry.stored));
    const activeIds = new Set(activeEntries.map(([id]) => id));
    const globalIds = new Set(globalList.map((item) => item.provider));
    const unconfiguredLoginable = sortedEntries.filter(
      ([id, entry]) => !entry.configured && !entry.stored && !globalIds.has(id) && entry.interactiveLogin,
    );

    const listItems: ItemListEntry[] = [];
    for (const item of globalList) {
      if (activeIds.has(item.provider)) continue;
      listItems.push({
        title: item.provider,
        subtitle: `${item.models.length} 模型 · 管理员配置`,
        badge: "全局",
      });
    }

    for (const [id, entry] of activeEntries) {
      const authed = Boolean(entry.stored || entry.configured?.authConfigured);
      const actions: ActionButton[] = [];
      if (entry.stored) {
        actions.push({
          label: "退出",
          action: "provider.logout.inline",
          value: id,
          style: "default",
          confirm: {
            title: "确认退出登录",
            text: `删除已保存的 ${entry.name} 个人凭据？`,
          },
        });
      } else if (!authed && entry.interactiveLogin) {
        actions.push({
          label: "登录",
          action: "provider.auth.select",
          value: id,
          style: "primary",
          ...(isGroupScope ? { disabled: true, disabledReason: "请在机器人私聊中认证" } : {}),
        });
      }

      let subtitle: string;
      if (entry.configured && !entry.configured.builtInOverride) {
        subtitle = `${entry.configured.models.length} 模型 · ${authed ? "已认证" : "未认证"}`;
        if (this.provider.capabilities.customProviders) {
          actions.push({
            label: "删除",
            action: "provider.remove.inline",
            value: id,
            style: "danger",
            confirm: {
              title: "确认删除供应商",
              text: `删除自定义供应商 ${id}？（个人凭据不受影响）`,
            },
          });
        }
      } else if (entry.configured?.builtInOverride) {
        subtitle = `自定义地址 · ${authed ? "已认证" : "未认证"}`;
        if (this.provider.capabilities.builtInOverrides) {
          actions.push({
            label: "重置",
            action: "provider.reset.inline",
            value: id,
            style: "default",
            confirm: {
              title: "确认重置供应商",
              text: `清除 ${id} 的自定义地址覆盖并恢复默认配置？`,
            },
          });
        }
      } else {
        const authKind = entry.stored?.type === "oauth" ? "OAuth" : "API Key";
        subtitle = `${authKind} · 已认证`;
      }

      listItems.push({
        title: id,
        subtitle,
        ...(actions.length > 0 ? { actions } : {}),
      });
    }

    const addPicker = unconfiguredLoginable.length > 0
      ? {
          action: "provider.auth.select",
          placeholder: isGroupScope
            ? "接入其他内置供应商（请私聊操作）"
            : `接入其他内置供应商（${unconfiguredLoginable.length} 个可用）…`,
          options: unconfiguredLoginable.map(([id, entry]) => ({
            label: `${entry.name} · ${[...new Set(entry.methods)].join("/")}`,
            value: id,
          })),
          ...(isGroupScope ? { disabled: true, disabledReason: "请在机器人私聊中认证" } : {}),
        }
      : undefined;

    const plainLines: string[] = [];
    for (const item of globalList) {
      if (!activeIds.has(item.provider)) {
        plainLines.push(`${item.provider} · 全局（${item.models.length} 个模型）`);
      }
    }
    for (const [id, entry] of sortedEntries) {
      const config = entry.configured ? `自定义 · ${entry.configured.models.length} 个模型` : "内置";
      const auth = entry.stored || entry.configured?.authConfigured
        ? "已认证"
        : entry.methods.length > 0
          ? `可认证：${[...new Set(entry.methods)].join("/")}`
          : "外部认证";
      plainLines.push(`${id} · ${entry.name} · ${config} · ${auth}`);
    }

    const title = notice ? `供应商管理 · ${notice}` : "供应商管理";
    if (listItems.length === 0 && !addPicker) {
      return { title, text: "当前没有可用供应商。" };
    }
    return {
      title,
      text: listItems.length === 0
        ? "尚未配置个人供应商，可直接从下方选择内置供应商接入。"
        : "",
      fallbackText: [
        "供应商：",
        ...plainLines.map((line) => `- ${line}`),
        "",
        "认证：/provider auth <provider>（或 /login）",
        "退出：/provider logout <provider>（或 /logout）",
        "添加：/provider add <名称> <Base URL> [模型ID,模型ID]",
      ].join("\n"),
      interaction: {
        type: "item_list",
        items: listItems,
        ...(addPicker ? { addPicker } : {}),
      },
    };
  }

  async handleProviderInlineLogout(
    user: UserRecord,
    providerId: string,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    if (!this.supportsCommand("provider")) {
      return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持供应商认证管理。` };
    }
    const normalizedId = providerId.trim().toLowerCase();
    const runtime = await this.chat.openUserRuntime({
      userId: user.userId,
      workspaceDir: this.userSpace.workspace(user.userId),
      agentDir: this.userSpace.agentDir(user.userId),
      conversationScope,
      preferredDefaultModel,
    });
    const ctx: CommandContext = { user, args: "", chat: runtime, userSpace: this.userSpace, conversationScope };
    const credentials = await runtime.listStoredCredentials();
    const target = credentials.find((item) => item.providerId.toLowerCase() === normalizedId);
    if (!target) {
      return this.buildProviderListResult(ctx, `${normalizedId} 尚未保存凭据`);
    }
    await runtime.logout(target.providerId);
    return this.buildProviderListResult(ctx, `已退出 ${target.providerId}`);
  }

  async handleProviderInlineRemove(
    user: UserRecord,
    providerId: string,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    if (!this.supportsCommand("provider") || !this.provider.capabilities.customProviders) {
      return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持删除个人供应商。` };
    }
    const normalizedId = providerId.trim().toLowerCase();
    const runtime = await this.chat.openUserRuntime({
      userId: user.userId,
      workspaceDir: this.userSpace.workspace(user.userId),
      agentDir: this.userSpace.agentDir(user.userId),
      conversationScope,
      preferredDefaultModel,
    });
    const ctx: CommandContext = { user, args: "", chat: runtime, userSpace: this.userSpace, conversationScope };
    const current = await this.provider.get(user.userId, normalizedId);
    if (!current) {
      return this.buildProviderListResult(ctx, `${normalizedId} 已不存在`);
    }
    await this.provider.remove(user.userId, normalizedId);
    await runtime.invalidate();
    return this.buildProviderListResult(ctx, `已删除 ${normalizedId}`);
  }

  async handleProviderInlineReset(
    user: UserRecord,
    providerId: string,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    if (!this.supportsCommand("provider") || !this.provider.capabilities.builtInOverrides) {
      return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持重置内置供应商覆盖。` };
    }
    const normalizedId = providerId.trim().toLowerCase();
    const runtime = await this.chat.openUserRuntime({
      userId: user.userId,
      workspaceDir: this.userSpace.workspace(user.userId),
      agentDir: this.userSpace.agentDir(user.userId),
      conversationScope,
      preferredDefaultModel,
    });
    const ctx: CommandContext = { user, args: "", chat: runtime, userSpace: this.userSpace, conversationScope };
    const current = await this.provider.get(user.userId, normalizedId);
    if (!current?.builtInOverride) {
      return this.buildProviderListResult(ctx, `${normalizedId} 无需重置`);
    }
    await this.provider.reset(user.userId, normalizedId);
    await runtime.invalidate();
    return this.buildProviderListResult(ctx, `已重置 ${normalizedId}`);
  }

  private async handleProviderCommand(ctx: CommandContext): Promise<CommandResult> {
    const [subcommandRaw = "list", ...rest] = ctx.args.trim().split(/\s+/).filter(Boolean);
    const subcommand = subcommandRaw.toLowerCase();
    if (subcommand === "list") {
      return this.buildProviderListResult(ctx);
    }
    if (subcommand === "protocol") {
      if (!this.provider.capabilities.customProviders && !this.provider.capabilities.builtInOverrides) {
        return { title: "能力不支持", text: `当前 Provider 后端（${this.provider.id}）不支持自定义供应商配置。` };
      }
      const [token, api] = rest;
      if (!token || !api) throw new Error("缺少协议选择参数。");
      return this.providerDraftResult(await this.provider.chooseProtocol(ctx.user.userId, token, api));
    }
    if (subcommand === "save") {
      if (!this.provider.capabilities.customProviders && !this.provider.capabilities.builtInOverrides) {
        return { title: "能力不支持", text: `当前 Provider 后端（${this.provider.id}）不支持保存供应商配置。` };
      }
      const token = rest[0];
      if (!token) throw new Error("缺少供应商配置确认 token。");
      const saved = await this.provider.commit(ctx.user.userId, token);
      await ctx.chat.invalidate();
      const isGroupScope = Boolean(ctx.conversationScope && ctx.conversationScope.kind !== "direct");
      const canContinueAuth = !isGroupScope && Boolean(ctx.requestContext?.requestSecret);
      if (!saved.authConfigured && canContinueAuth) {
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
            : isGroupScope
              ? `请在机器人私聊中发送 \`/provider auth ${saved.id}\` 完成安全认证。`
              : `当前渠道未继续安全认证；使用 /provider auth ${saved.id} 完成认证。`,
        ].join("\n"),
      };
    }
    if (subcommand === "cancel") {
      const token = rest[0];
      const cancelled = token ? await this.provider.cancel(ctx.user.userId, token) : false;
      return {
        title: cancelled ? "供应商配置 · 已取消" : "供应商配置",
        text: cancelled ? "已取消。" : "请求不存在或已过期。",
        ...(token
          ? {
              interaction: {
                type: "confirmation" as const,
                confirmAction: "provider.save",
                cancelAction: "provider.cancel",
                token,
                confirmLabel: "保存配置",
                cancelLabel: cancelled ? "已取消" : "已失效",
                disabled: true,
              },
            }
          : {}),
      };
    }
    if (subcommand === "auth") return this.handleProviderAuth(ctx, rest.join(" "));
    if (subcommand === "logout") return this.handleProviderLogout(ctx, rest.join(" "));
    if (subcommand === "reset") {
      if (!this.provider.capabilities.builtInOverrides) {
        return { title: "能力不支持", text: `当前 Provider 后端（${this.provider.id}）不支持重置内置供应商覆盖。` };
      }
      const providerId = rest[0]?.trim().toLowerCase();
      const confirmed = rest[1] === "--confirm";
      if (!providerId) return { title: "供应商管理", text: "用法：`/provider reset <供应商 ID>`" };
      const current = await this.provider.get(ctx.user.userId, providerId);
      if (!current) {
        if (confirmed) {
          return {
            title: "供应商已重置",
            text: `${providerId} 当前没有用户级覆盖（已恢复默认配置）。`,
            interaction: {
              type: "confirmation",
              confirmAction: "provider.reset.confirm",
              cancelAction: "provider.reset.cancel",
              token: providerId,
              confirmLabel: "已重置",
              cancelLabel: "取消",
              disabled: true,
            },
          };
        }
        throw new Error(`供应商用户覆盖不存在: ${providerId}`);
      }
      if (!current.builtInOverride) throw new Error("自定义供应商不能 reset；请使用 /provider remove。");
      if (!confirmed) {
        return {
          title: "确认重置供应商",
          text: [
            `- Provider：\`${providerId}\``,
            "将删除用户级 Base URL 覆盖并恢复内置默认配置，个人凭据不受影响。",
          ].join("\n"),
          fallbackText: [
            `确认重置供应商：${providerId}`,
            "将删除用户级 Base URL 覆盖并恢复内置默认配置。",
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
            confirmText: `确认删除 ${providerId} 的用户级覆盖并恢复内置默认配置？`,
          },
        };
      }
      await this.provider.reset(ctx.user.userId, providerId);
      await ctx.chat.invalidate();
      return {
        title: "供应商已重置",
        text: `${providerId} 已恢复内置默认配置；用户认证未删除。`,
        interaction: {
          type: "confirmation",
          confirmAction: "provider.reset.confirm",
          cancelAction: "provider.reset.cancel",
          token: providerId,
          confirmLabel: "已重置",
          cancelLabel: "取消",
          disabled: true,
        },
      };
    }
    if (subcommand === "remove") {
      if (!this.provider.capabilities.customProviders) {
        return { title: "能力不支持", text: `当前 Provider 后端（${this.provider.id}）不支持删除自定义供应商。` };
      }
      const providerId = rest[0]?.trim().toLowerCase();
      const confirmed = rest[1] === "--confirm";
      if (!providerId) return { title: "供应商管理", text: "用法：`/provider remove <供应商 ID>`" };
      const current = await this.provider.get(ctx.user.userId, providerId);
      if (!current) {
        if (confirmed) {
          return {
            title: "供应商已删除",
            text: `${providerId} 已不存在。`,
            interaction: {
              type: "confirmation",
              confirmAction: "provider.remove.confirm",
              cancelAction: "provider.remove.cancel",
              token: providerId,
              confirmLabel: "已删除",
              cancelLabel: "取消",
              disabled: true,
            },
          };
        }
        throw new Error(`供应商不存在: ${providerId}`);
      }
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
      return {
        title: "供应商已删除",
        text: providerId,
        interaction: {
          type: "confirmation",
          confirmAction: "provider.remove.confirm",
          cancelAction: "provider.remove.cancel",
          token: providerId,
          confirmLabel: "已删除",
          cancelLabel: "取消",
          disabled: true,
        },
      };
    }
    if (subcommand === "add" || subcommand === "edit") {
      if (!this.provider.capabilities.customProviders && !this.provider.capabilities.builtInOverrides) {
        return { title: "能力不支持", text: `当前 Provider 后端（${this.provider.id}）不支持新增或修改供应商配置。` };
      }
      const [providerId, baseUrl, ...modelTokens] = rest;
      if (!providerId || !baseUrl) {
        return { title: "供应商管理", text: `用法：\`/provider ${subcommand} <名称> <Base URL> [模型ID,模型ID]\`` };
      }
      const requestedModelIds = modelTokens
        .join(" ")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      const result = await this.provider.prepareAuto(
        ctx.user.userId,
        subcommand,
        providerId,
        baseUrl,
        requestedModelIds,
      );
      return result.kind === "protocol-choice"
        ? this.providerProtocolResult(result)
        : this.providerDraftResult(result);
    }
    return { title: "供应商管理", text: "发送 `/provider` 查看与管理供应商，或使用 `/provider add <名称> <Base URL>` 新增。" };
  }

  private settingsResult(
    settings: Awaited<ReturnType<UserAgentRuntime["getSafeSettings"]>>,
    title = "个人设置",
  ): CommandResult {
    const items: ToggleOption[] = [
      {
        label: "自动压缩上下文",
        checked: settings.autoCompact,
        action: "settings.toggle",
        checkedValue: "autoCompact|on",
        uncheckedValue: "autoCompact|off",
      },
      {
        label: "出错自动重试",
        checked: settings.autoRetry,
        action: "settings.toggle",
        checkedValue: "autoRetry|on",
        uncheckedValue: "autoRetry|off",
      },
      {
        label: "允许发送图片给模型",
        checked: !settings.blockImages,
        action: "settings.toggle",
        checkedValue: "blockImages|off",
        uncheckedValue: "blockImages|on",
      },
      {
        label: "启用技能命令",
        checked: settings.enableSkillCommands,
        action: "settings.toggle",
        checkedValue: "enableSkillCommands|on",
        uncheckedValue: "enableSkillCommands|off",
      },
    ];
    const fallbackItems = [
      { key: "autoCompact", label: "自动压缩上下文", value: settings.autoCompact },
      { key: "autoRetry", label: "出错自动重试", value: settings.autoRetry },
      { key: "blockImages", label: "禁止向模型发送图片", value: settings.blockImages },
      { key: "enableSkillCommands", label: "启用技能命令", value: settings.enableSkillCommands },
    ];
    return {
      title,
      text: "",
      fallbackText: [
        "个人设置：",
        ...fallbackItems.map((item, index) => `${index + 1}. ${item.label}: ${item.value ? "on" : "off"} — /settings ${item.key} ${item.value ? "off" : "on"}`),
      ].join("\n"),
      interaction: {
        type: "toggles",
        items,
      },
    };
  }

  private async handleSettingsCommand(ctx: CommandContext): Promise<CommandResult> {
    const args = ctx.args.trim().split(/\s+/).filter(Boolean);
    if (args.length === 0) return this.settingsResult(await ctx.chat.getSafeSettings());
    const aliases: Record<string, { key: import("../ports/agent/types.js").SafeSettingKey; invert?: boolean }> = {
      autocompact: { key: "autoCompact" },
      "auto-compact": { key: "autoCompact" },
      autoretry: { key: "autoRetry" },
      "auto-retry": { key: "autoRetry" },
      blockimages: { key: "blockImages" },
      "block-images": { key: "blockImages" },
      allowimages: { key: "blockImages", invert: true },
      "allow-images": { key: "blockImages", invert: true },
      enableskillcommands: { key: "enableSkillCommands" },
      "enable-skill-commands": { key: "enableSkillCommands" },
    };
    const matched = aliases[(args[0] ?? "").toLowerCase()];
    if (!matched) return { title: "个人设置", text: "不支持的设置项，发送 `/settings` 查看可调开关。" };
    const value = (args[1] ?? "").toLowerCase();
    if (value !== "on" && value !== "off") return { title: "个人设置", text: `用法：\`/settings ${args[0]} <on|off>\`` };
    const enabled = matched.invert ? value !== "on" : value === "on";
    return this.settingsResult(await ctx.chat.setSafeSetting(matched.key, enabled), "个人设置 · 已保存");
  }

  private scopedViewKey(userId: string, scope?: ConversationScope): string {
    return `${userId}:${scope ? `${scope.kind}:${scope.id}` : "default"}`;
  }

  private pruneScopedViews(forInsert = false): void {
    const now = Date.now();
    for (const [key, item] of this.scopedVisibleViews) {
      if (item.expiresAt <= now) this.scopedVisibleViews.delete(key);
    }
    if (!forInsert) return;
    while (this.scopedVisibleViews.size >= MAX_PENDING_ENTRIES) {
      const oldest = this.scopedVisibleViews.keys().next().value as string | undefined;
      if (!oldest) break;
      this.scopedVisibleViews.delete(oldest);
    }
  }

  private modelScopeResult(
    scope: ModelScopeInfo,
    options?: {
      userId?: string;
      conversationScope?: ConversationScope;
      page?: number;
      filterKeyword?: string;
      locked?: boolean;
      statusNote?: string;
    },
  ): CommandResult {
    if (scope.models.length === 0) {
      return {
        title: "常用模型",
        text: "当前没有可用模型。请联系管理员配置全局模型，或使用 `/provider` 接入个人供应商。",
      };
    }
    const sorted = sortModelsForDisplay(scope.models);
    const filtered = options?.filterKeyword ? filterModelsByQuery(sorted, options.filterKeyword) : sorted;
    const enabledCount = scope.models.filter((model) => model.enabled).length;
    const pageSize = 100;
    const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
    const currentPage = Math.min(Math.max(1, options?.page ?? 1), pageCount);
    const pageModels = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const selectedValues = pageModels.filter((model) => model.enabled).map((model) => modelValue(model));
    const locked = Boolean(options?.locked);
    if (options?.userId) {
      const viewKey = this.scopedViewKey(options.userId, options.conversationScope);
      if (locked || pageModels.length >= scope.models.length) {
        this.pruneScopedViews(false);
        this.scopedVisibleViews.delete(viewKey);
      } else {
        this.pruneScopedViews(true);
        this.scopedVisibleViews.set(viewKey, {
          visibleIds: new Set(pageModels.map((model) => modelValue(model))),
          expiresAt: Date.now() + SCOPED_FILTER_TTL_MS,
        });
      }
    }
    const titleBase = options?.filterKeyword ? `常用模型 · 筛选：${options.filterKeyword}` : "常用模型";
    const title = options?.statusNote
      ? `${titleBase} · ${options.statusNote}`
      : `${titleBase}（${enabledCount}/${scope.models.length}）`;
    const notes: string[] = [];
    if (filtered.length > pageSize) {
      const rangeStart = (currentPage - 1) * pageSize + 1;
      const rangeEnd = Math.min(currentPage * pageSize, filtered.length);
      notes.push(`共 ${filtered.length} 个模型，当前展示第 ${rangeStart}–${rangeEnd} 个；可发送 \`/scoped-models <关键词>\` 筛选。`);
    }
    if (scope.diagnostics.length > 0) {
      notes.push(`配置提示：${scope.diagnostics.join("；")}`);
    }
    const lines = filtered.map((model, index) =>
      `${String(index + 1).padStart(2, "0")}. ${model.enabled ? "✓" : "○"} ${modelValue(model)}${model.current ? " · 当前" : ""}`,
    );
    const actions: ActionButton[] = [
      {
        label: locked && options?.statusNote === "已恢复全部" ? "已恢复全部" : "恢复全部",
        action: "models.scope.toggle",
        value: "__reset_save__",
        style: "default",
        ...(locked ? { disabled: true } : {}),
      },
    ];
    return {
      title,
      text: notes.join("\n"),
      fallbackText: [
        scope.allEnabled ? `已启用全部 ${scope.models.length} 个模型。` : `已启用 ${enabledCount}/${scope.models.length} 个模型。`,
        ...lines,
        "",
        "切换：/scoped-models toggle <序号|provider/modelId>",
        "保存：/scoped-models save",
        "恢复全部并保存：/scoped-models reset --save",
      ].join("\n"),
      interaction: {
        type: "multi_picker",
        action: "models.scope.save",
        placeholder: "选择常用模型（可多选）",
        options: pageModels.map((model) => ({
          label: `[${model.provider}] ${model.name || model.id}`,
          value: modelValue(model),
        })),
        selectedValues,
        submitLabel: locked && options?.statusNote === "已保存" ? "已保存" : "保存",
        actions,
        ...(locked ? { disabled: true } : {}),
      },
    };
  }

  async applyScopedModelsBatch(
    user: UserRecord,
    selectedRefs: string[],
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    if (!this.supportsCommand("scoped-models")) {
      return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持常用模型范围。` };
    }
    const runtime = await this.chat.openUserRuntime({
      userId: user.userId,
      workspaceDir: this.userSpace.workspace(user.userId),
      agentDir: this.userSpace.agentDir(user.userId),
      conversationScope,
      preferredDefaultModel,
    });
    const normalized = [...new Set(selectedRefs.map((ref) => ref.trim()).filter(Boolean))];
    this.pruneScopedViews();
    const viewKey = this.scopedViewKey(user.userId, conversationScope);
    const partialView = this.scopedVisibleViews.get(viewKey);
    let mergedRefs = normalized;
    if (partialView) {
      const current = await runtime.getModelScope();
      const preservedOutsideView = current.models
        .filter((model) => model.enabled && !partialView.visibleIds.has(modelValue(model)))
        .map((model) => modelValue(model));
      mergedRefs = [...new Set([...preservedOutsideView, ...normalized])];
    }
    if (mergedRefs.length === 0) {
      throw new Error("至少需要保留一个模型；如需恢复全部模型，请点击「恢复全部」。");
    }
    let scope: ModelScopeInfo;
    if (runtime.setModelScope) {
      scope = await runtime.setModelScope(mergedRefs, true);
    } else {
      const current = await runtime.getModelScope();
      const targetSet = new Set(mergedRefs);
      for (const model of current.models) {
        const ref = modelValue(model);
        const want = targetSet.has(ref);
        if (want && !model.enabled) {
          await runtime.toggleScopedModel(model.provider, model.id);
        }
      }
      for (const model of current.models) {
        const ref = modelValue(model);
        const want = targetSet.has(ref);
        if (!want && model.enabled) {
          await runtime.toggleScopedModel(model.provider, model.id);
        }
      }
      scope = await runtime.saveModelScope();
    }
    this.scopedVisibleViews.delete(viewKey);
    return this.modelScopeResult(scope, { userId: user.userId, conversationScope, locked: true, statusNote: "已保存" });
  }

  private async handleScopedModelsCommand(ctx: CommandContext): Promise<CommandResult> {
    const [subcommand = "list", ...rest] = ctx.args.trim().split(/\s+/).filter(Boolean);
    const baseOpts = { userId: ctx.user.userId, conversationScope: ctx.conversationScope };
    const loadScope = async (): Promise<ModelScopeInfo | CommandResult> => {
      try {
        return await ctx.chat.getModelScope();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/没有可用的?模型/.test(msg)) {
          return {
            title: "常用模型",
            text: "当前没有可用模型。请联系管理员配置全局模型，或使用 `/provider` 接入个人供应商。",
          };
        }
        throw error;
      }
    };
    if (subcommand === "list") {
      const scope = await loadScope();
      return "models" in scope ? this.modelScopeResult(scope, baseOpts) : scope;
    }
    if (subcommand === "page") {
      const page = Number(rest[0]);
      if (!Number.isInteger(page) || page < 1) throw new Error("页码无效。");
      const scope = await loadScope();
      return "models" in scope ? this.modelScopeResult(scope, { ...baseOpts, page }) : scope;
    }
    if (subcommand === "save") {
      const scope = await ctx.chat.saveModelScope();
      return this.modelScopeResult(scope, { ...baseOpts, locked: true, statusNote: "已保存" });
    }
    if (subcommand === "reset") {
      const persist = rest.includes("--save");
      const scope = await ctx.chat.resetModelScope(persist);
      return this.modelScopeResult(scope, {
        ...baseOpts,
        locked: persist,
        statusNote: persist ? "已恢复全部" : "当前会话已恢复全部",
      });
    }
    if (subcommand === "toggle") {
      const reference = rest.join(" ");
      if (!reference) return { title: "常用模型", text: "用法：`/scoped-models toggle <序号|provider/modelId>`" };
      const scope = await loadScope();
      if (!("models" in scope)) return scope;
      const sorted = sortModelsForDisplay(scope.models);
      const selected = /^\d+$/.test(reference)
        ? sorted[Number(reference) - 1]
        : sorted.find((model) => modelValue(model) === reference);
      if (!selected) return { title: "常用模型", text: `未找到模型：${reference}` };
      return this.modelScopeResult(await ctx.chat.toggleScopedModel(selected.provider, selected.id), baseOpts);
    }
    const keyword = ctx.args.trim();
    const scope = await loadScope();
    if (!("models" in scope)) return scope;
    if (scope.models.length === 0) {
      return {
        title: "常用模型",
        text: "当前没有可用模型。请联系管理员配置全局模型，或使用 `/provider` 接入个人供应商。",
      };
    }
    const matched = filterModelsByQuery(scope.models, keyword);
    if (matched.length === 0) {
      return { title: "常用模型", text: `未找到匹配 “${keyword}” 的模型。` };
    }
    return this.modelScopeResult(scope, { ...baseOpts, filterKeyword: keyword });
  }

  private async handleProviderAuth(
    ctx: CommandContext,
    providerValue: string,
    resultOptions?: { title: string; prefix: string[] },
  ): Promise<CommandResult> {
    if (ctx.conversationScope && ctx.conversationScope.kind !== "direct") {
      return {
        title: "仅限私聊认证",
        text: "为避免在群聊中泄露授权链接、设备码或凭据，请在机器人单聊中执行 `/provider` 或 `/login` 完成认证。",
      };
    }
    const supportedAuth = new Set(ctx.chat.capabilities.authentication);
    const supportsOAuth = supportedAuth.has("oauth") || supportedAuth.has("device_code");
    const supportsApiKey = supportedAuth.has("api_key");
    if (!supportsOAuth && !supportsApiKey) {
      return {
        title: "能力不支持",
        text: `当前 Agent Backend（${ctx.chat.backendId}）不支持交互式供应商认证。`,
      };
    }
    const providerRef = providerValue.trim().toLowerCase();
    const methods = (await ctx.chat.listLoginMethods()).filter(
      (item) => (item.type === "oauth" && supportsOAuth) || (item.type === "api_key" && supportsApiKey),
    );
    if (!providerRef) {
      const providers = new Map<string, typeof methods>();
      for (const method of methods) {
        if (method.type !== "oauth" && !method.interactive) continue;
        providers.set(method.providerId, [...(providers.get(method.providerId) ?? []), method]);
      }
      if (providers.size === 0) {
        return {
          title: "供应商认证",
          text: "当前没有可交互认证的供应商。",
        };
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
        text: "该供应商的认证由环境变量、云凭据或外部配置提供，当前后端没有可交互执行的登录步骤。",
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
      title: resultOptions?.title ?? "已完成认证",
      text: [...(resultOptions?.prefix ?? []), `已完成 \`${loggedIn.providerName}\` 认证，发送 \`/model\` 即可切换模型。`].join("\n"),
      fallbackText: [...(resultOptions?.prefix ?? []), `已完成 ${loggedIn.providerName} 认证，可使用 /model 选择模型。`].join("\n"),
    };
  }

  private async handleProviderLogout(ctx: CommandContext, providerValue: string): Promise<CommandResult> {
    const args = providerValue.trim().split(/\s+/).filter(Boolean);
    const confirmed = args.at(-1) === "--confirm";
    const providerArgs = confirmed ? args.slice(0, -1) : args;
    const providerId = providerArgs[0]?.trim().toLowerCase();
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
      item.providerId.toLowerCase() === providerId || (/^\d+$/.test(providerId) && index === Number(providerId) - 1),
    );
    if (!selected) {
      if (confirmed) {
        return {
          title: "已退出登录",
          text: `没有已保存的 ${providerId} 用户凭据（可能已退出）。`,
          interaction: {
            type: "confirmation",
            confirmAction: "provider.logout.confirm",
            cancelAction: "provider.logout.cancel",
            token: providerId,
            confirmLabel: "已退出",
            cancelLabel: "取消",
            disabled: true,
          },
        };
      }
      throw new Error(`没有已保存的供应商用户凭据：${providerId}`);
    }
    if (!confirmed) {
      return {
        title: "确认退出登录",
        text: [
          `供应商：${selected.providerName}（${selected.providerId}）`,
          selected.type === "oauth" ? "将删除已保存的 OAuth 凭据。" : "将删除已保存的 API Key。",
          "环境变量和供应商配置文件中的配置不会改变。",
        ].join("\n"),
        fallbackText: [
          `确认退出 ${selected.providerName}：`,
          `发送 /provider logout ${selected.providerId} --confirm`,
          "环境变量和供应商配置文件中的配置不会改变。",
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
        : `已删除 ${removed.providerName} 保存的 API Key。环境变量和供应商配置文件中的配置未改变。`,
      interaction: {
        type: "confirmation",
        confirmAction: "provider.logout.confirm",
        cancelAction: "provider.logout.cancel",
        token: selected.providerId,
        confirmLabel: "已退出",
        cancelLabel: "取消",
        disabled: true,
      },
    };
  }

  private async handleThinkingCommand(ctx: CommandContext): Promise<CommandResult> {
    const rawArgs = ctx.args.trim().split(/\s+/).filter(Boolean);
    const persist = rawArgs.includes("--default");
    const argText = rawArgs.filter((item) => item !== "--default").join(" ");
    let current;
    try {
      current = await ctx.chat.getThinking();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/没有可用的?模型/.test(msg)) {
        return {
          title: "思考等级",
          text: "当前没有可用模型。请联系管理员配置全局模型，或使用 `/provider` 接入个人供应商。",
        };
      }
      throw error;
    }
    if (!current.supported || current.available.length === 0) {
      return {
        title: "思考等级",
        text: `当前模型 ${modelValue(current.model)} 不支持可调思考等级。`,
      };
    }

    const arg = argText.toLowerCase();
    const buildThinkingOptions = (available: readonly string[]) =>
      available.map((level) => ({
        label: thinkingLabel(level),
        value: level,
      }));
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
      const supportsPersist = ctx.chat.capabilities.models.persistentDefault;
      const effectivePersist = persist && supportsPersist;
      const changed = await ctx.chat.setThinking(selected, effectivePersist);
      return {
        title: effectivePersist ? "思考等级 · 已设为默认" : "思考等级 · 已切换",
        text: "",
        fallbackText: [
          `当前等级：${thinkingLabel(changed.current)}`,
          `当前模型：${modelValue(changed.model)}`,
          effectivePersist
            ? "已保存为个人默认思考等级。"
            : supportsPersist
              ? `仅当前会话生效（设为个人默认请发 /thinking ${changed.current} --default）。`
              : "仅当前会话生效。",
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "thinking.select",
          placeholder: "选择思考等级",
          selectedValue: changed.current,
          options: buildThinkingOptions(changed.available),
          ...(supportsPersist
            ? {
                actions: [
                  {
                    label: effectivePersist ? "已设为默认" : "设为默认",
                    action: "thinking.select.default",
                    value: changed.current,
                    style: "default" as const,
                    ...(effectivePersist ? { disabled: true } : {}),
                  },
                ],
              }
            : {}),
        },
      };
    }

    return {
      title: "思考等级",
      text: "",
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
        options: buildThinkingOptions(current.available),
      },
    };
  }

  private async handleForkCommand(ctx: CommandContext): Promise<CommandResult> {
    const points = await ctx.chat.listForkPoints();
    if (points.length === 0) {
      return { title: "分叉会话", text: "当前会话没有可用于分叉的用户消息。" };
    }

    const options = points.map((point, index) => ({
      label: `${String(index + 1).padStart(2, "0")} · ${point.text.replace(/\s+/g, " ").trim().slice(0, 88)}`,
      value: point.entryId,
    }));
    const arg = ctx.args.trim();
    if (arg) {
      const selected = resolveByIndexOrPrefix(points, arg, (point) => point.entryId, "分叉位置");
      let forked;
      try {
        forked = await ctx.chat.forkSession(selected.entryId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/尚未完成首轮对话/.test(msg)) {
          return { title: "分叉会话", text: msg };
        }
        throw error;
      }
      return {
        title: "分叉会话 · 已创建新会话",
        text: [
          `新会话 \`${forked.id.slice(0, 8)}\` · 模型 \`${modelValue(forked.model)}\``,
          ...(forked.selectedText ? ["", "待编辑消息：", forked.selectedText] : []),
        ].join("\n"),
        fallbackText: [
          `分叉位置：${selected.text.replace(/\s+/g, " ").trim().slice(0, 120)}`,
          `新会话 ID：${forked.id}`,
          `模型：${modelValue(forked.model)}`,
          ...(forked.selectedText ? ["", "待编辑消息：", forked.selectedText] : []),
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "session.fork",
          placeholder: "选择分叉起点",
          selectedValue: selected.entryId,
          options,
          disabled: true,
        },
      };
    }

    const lines = points.map((point, index) =>
      `${String(index + 1).padStart(2, " ")}. ${point.text.replace(/\s+/g, " ").trim().slice(0, 100)}`,
    );
    return {
      title: "分叉会话",
      text: "",
      fallbackText: ["可分叉位置（发送 `/fork 序号`）：", ...lines].join("\n"),
      interaction: {
        type: "picker",
        action: "session.fork",
        placeholder: "选择从哪条历史消息前分叉…",
        options,
      },
    };
  }

  private async handleTreeCommand(ctx: CommandContext): Promise<CommandResult> {
    const points = await ctx.chat.listTreePoints();
    if (points.length === 0) {
      return { title: "对话历史节点", text: "当前会话还没有可切换的历史节点。" };
    }

    const options = points.map((point, index) => ({
      label: `${String(index + 1).padStart(2, "0")} · ${"· ".repeat(Math.min(point.depth, 5))}${point.label}`,
      value: point.entryId,
    }));
    const arg = ctx.args.trim();
    if (arg) {
      const [reference, mode = "ask"] = arg.split(/\s+/, 2);
      const selected = resolveByIndexOrPrefix(points, reference!, (point) => point.entryId, "对话节点");
      if (selected.current) return { title: "对话历史节点", text: "当前已经位于该节点。" };
      if (mode === "ask") {
        const skipPrompt = await ctx.chat.getBranchSummarySkipPrompt();
        if (!skipPrompt) {
          return {
            title: "对话历史节点",
            text: "",
            fallbackText: [
              `目标节点：${selected.label}`,
              `发送 \`/tree ${selected.entryId} no-summary\` 直接切换。`,
              `发送 \`/tree ${selected.entryId} summarize\` 生成分支摘要后切换。`,
              `发送 \`/tree ${selected.entryId} summarize <自定义指令>\` 使用自定义摘要要求。`,
            ].join("\n"),
            interaction: {
              type: "picker",
              action: "session.tree",
              placeholder: "选择要切回的对话节点",
              selectedValue: selected.entryId,
              options,
              actions: [
                {
                  label: "摘要后切换",
                  action: "session.tree.confirm",
                  value: `${selected.entryId}|summarize`,
                  style: "primary",
                },
                {
                  label: "直接切换",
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
      const showedChoiceButtons = mode === "summarize" || mode === "no-summary";
      return {
        title: summarize ? "对话历史节点 · 已摘要切换" : "对话历史节点 · 已切换",
        text: [
          `模型 \`${modelValue(navigated.model)}\` · 上下文 ${contextValue(navigated.context)}`,
          ...(navigated.editorText ? ["", "待编辑消息：", navigated.editorText] : []),
        ].join("\n"),
        fallbackText: [
          `- 当前节点：${selected.label}`,
          `- 分支摘要：${summarize ? customInstructions ? "已按自定义指令生成" : "已生成" : "未生成"}`,
          `- 模型：${modelValue(navigated.model)}`,
          `- 上下文：${contextValue(navigated.context)}`,
          ...(navigated.editorText ? ["", "待编辑消息：", navigated.editorText] : []),
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "session.tree",
          placeholder: "选择要切回的对话节点",
          selectedValue: selected.entryId,
          options,
          disabled: true,
          ...(showedChoiceButtons
            ? {
                actions: [
                  {
                    label: summarize ? "已摘要切换" : "摘要后切换",
                    action: "session.tree.confirm",
                    value: `${selected.entryId}|summarize`,
                    style: "primary" as const,
                    disabled: true,
                  },
                  {
                    label: summarize ? "直接切换" : "已直接切换",
                    action: "session.tree.confirm",
                    value: `${selected.entryId}|no-summary`,
                    style: "default" as const,
                    disabled: true,
                  },
                ],
              }
            : {}),
        },
      };
    }

    const lines = points.map((point, index) =>
      `${String(index + 1).padStart(2, " ")}. ${point.current ? "* " : "  "}${"  ".repeat(point.depth)}${point.label}`,
    );
    const current = points.find((point) => point.current);
    return {
      title: "对话历史节点",
      text: "",
      fallbackText: ["对话历史节点（发送 `/tree 序号` 切换）：", ...lines].join("\n"),
      interaction: {
        type: "picker",
        action: "session.tree",
        placeholder: "选择要切回的对话节点",
        selectedValue: current?.entryId,
        options,
      },
    };
  }

  private async handleExportCommand(ctx: CommandContext): Promise<CommandResult> {
    const allowedFormats = ctx.chat.capabilities.sessions.export;
    const defaultFormat = allowedFormats.includes("html") ? "html" : allowedFormats[0];
    if (!defaultFormat) {
      return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持导出会话。` };
    }
    const arg = ctx.args.trim();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outputPath = arg || `exports/session-${timestamp}.${defaultFormat}`;
    const lowerPath = outputPath.toLowerCase();
    if (!lowerPath.endsWith(".html") && !lowerPath.endsWith(".jsonl")) {
      return {
        title: "导出会话",
        text: "导出路径仅支持 `.html` 或 `.jsonl` 后缀，例如：`/export` 或 `/export exports/backup.jsonl`。",
      };
    }
    const format: "html" | "jsonl" = lowerPath.endsWith(".jsonl") ? "jsonl" : "html";
    if (!allowedFormats.includes(format)) {
      return {
        title: "能力不支持",
        text: `当前 Agent Backend（${this.chat.id}）仅支持导出：${allowedFormats.map((f) => `.${f}`).join("、")}。`,
      };
    }
    let resolvedOutput: { path: string; relativePath: string };
    try {
      resolvedOutput = await ctx.userSpace.resolveWorkspaceOutputPath(ctx.user.userId, outputPath);
    } catch (error) {
      return {
        title: "导出会话失败",
        text: error instanceof Error ? error.message : String(error),
      };
    }
    let result;
    try {
      result = await ctx.chat.exportSession(resolvedOutput.relativePath, format);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/还没有可导出的对话内容|尚未完成首轮对话|不支持导出 HTML/.test(msg)) {
        return { title: "暂无法导出", text: msg };
      }
      throw error;
    }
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
      text: proposal
        ? `\`${result.relativePath}\` · ${fileSize(proposal.size)}`
        : `\`${result.relativePath}\`（${result.format.toUpperCase()}）`,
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

  private pruneExpiredImports(forInsert = false): void {
    const now = Date.now();
    for (const [token, item] of this.pendingImports) {
      if (item.expiresAt <= now) this.pendingImports.delete(token);
    }
    if (!forInsert) return;
    while (this.pendingImports.size >= MAX_PENDING_ENTRIES) {
      const oldest = this.pendingImports.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pendingImports.delete(oldest);
    }
  }

  private createPendingImport(userId: string, relativePath: string): string {
    this.pruneExpiredImports(false);
    const userTokens: string[] = [];
    for (const [existingToken, item] of this.pendingImports) {
      if (item.userId === userId) userTokens.push(existingToken);
    }
    while (userTokens.length >= 5) {
      const oldest = userTokens.shift();
      if (oldest) this.pendingImports.delete(oldest);
    }
    this.pruneExpiredImports(true);
    const token = `imp_${randomUUID().slice(0, 12)}`;
    this.pendingImports.set(token, { userId, relativePath, expiresAt: Date.now() + IMPORT_CONFIRM_TTL_MS });
    return token;
  }

  cancelPendingImport(userId: string, token: string): string | undefined {
    this.pruneExpiredImports(false);
    const pending = this.pendingImports.get(token);
    if (!pending || pending.userId !== userId) return undefined;
    this.pendingImports.delete(token);
    return pending.relativePath;
  }

  async confirmPendingImport(
    user: UserRecord,
    token: string,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    this.pruneExpiredImports(false);
    const pending = this.pendingImports.get(token);
    if (!pending || pending.userId !== user.userId) {
      return { title: "导入会话", text: "导入确认请求不存在或已过期，请重新发送 `/import <路径.jsonl>`。" };
    }
    this.pendingImports.delete(token);
    const result = await this.execute(user, `/import ${pending.relativePath} --confirm`, undefined, conversationScope, preferredDefaultModel);
    if (result.title !== "会话已导入") {
      return result;
    }
    return {
      ...result,
      interaction: {
        type: "confirmation",
        confirmAction: "session.import.confirm",
        cancelAction: "session.import.cancel",
        token,
        confirmLabel: "已导入",
        cancelLabel: "取消",
        disabled: true,
      },
    };
  }

  /** 结构化交互 `session.import.select` 专用入口，避免通过字符串拼接触发 `--confirm` 标志注入。 */
  async promptImportSelection(
    user: UserRecord,
    relativePath: string,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<CommandResult> {
    if (!this.supportsCommand("import")) {
      return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持导入会话。` };
    }
    const cleanPath = relativePath.trim();
    if (!cleanPath || /[\r\n\0]/.test(cleanPath)) {
      return { title: "导入会话", text: "导入文件路径无效。" };
    }
    if (!cleanPath.toLowerCase().endsWith(".jsonl")) {
      return { title: "导入会话", text: "只能导入 `.jsonl` 格式的会话文件。" };
    }
    let input;
    try {
      input = await this.userSpace.readWorkspaceFile(user.userId, cleanPath);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/找不到文件/.test(msg)) {
        return { title: "导入会话", text: msg };
      }
      throw error;
    }
    const token = this.createPendingImport(user.userId, input.relativePath);
    return {
      title: "确认导入会话",
      text: `\`${input.relativePath}\` · ${fileSize(input.size)}（将替换当前活动会话）`,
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

  private async handleImportCommand(ctx: CommandContext): Promise<CommandResult> {
    const rawArg = ctx.args.trim();
    const confirmMatch = rawArg.match(/^(.*?)\s+--confirm$/);
    const confirmed = Boolean(confirmMatch) || rawArg === "--confirm";
    const relativePath = confirmMatch ? confirmMatch[1]!.trim() : rawArg === "--confirm" ? "" : rawArg;
    if (!relativePath) {
      let jsonlFiles: Array<{ relativePath: string; size: number; modified: Date }> = [];
      try {
        jsonlFiles = (await ctx.userSpace.listWorkspaceFiles(ctx.user.userId, { suffix: ".jsonl" })).slice(0, 100);
      } catch {
        jsonlFiles = [];
      }
      if (jsonlFiles.length === 0) {
        return {
          title: "导入会话",
          text: "工作区中没有可导入的 `.jsonl` 文件。可先发送 `.jsonl` 文件到聊天，或用 `/export exports/backup.jsonl` 导出。",
        };
      }
      return {
        title: "导入会话",
        text: "",
        fallbackText: [
          "工作区中的会话文件（发送 `/import <路径>`）：",
          ...jsonlFiles.map((file, idx) => `${idx + 1}. ${file.relativePath} (${fileSize(file.size)})`),
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "session.import.select",
          placeholder: "选择工作区中的会话文件…",
          options: jsonlFiles.map((file) => ({
            label: `${file.relativePath} · ${fileSize(file.size)}`,
            value: file.relativePath,
          })),
        },
      };
    }
    if (!relativePath.toLowerCase().endsWith(".jsonl")) {
      return { title: "导入会话", text: "只能导入 `.jsonl` 格式的会话文件。" };
    }
    let input;
    try {
      input = await ctx.userSpace.readWorkspaceFile(ctx.user.userId, relativePath);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/找不到文件/.test(msg)) {
        return { title: "导入会话", text: msg };
      }
      throw error;
    }
    if (!confirmed) {
      const token = this.createPendingImport(ctx.user.userId, input.relativePath);
      return {
        title: "确认导入会话",
        text: `\`${input.relativePath}\` · ${fileSize(input.size)}（将替换当前活动会话）`,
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
      text: `\`${input.relativePath}\` · 模型 \`${modelValue(imported.model)}\` · 上下文 ${contextValue(imported.context)}`,
      fallbackText: [
        `- 会话 ID：${imported.id}`,
        `- 模型：${modelValue(imported.model)}`,
        `- 上下文：${contextValue(imported.context)}`,
      ].join("\n"),
    };
  }

  private async handleResumeCommand(ctx: CommandContext): Promise<CommandResult> {
    const sessions = await ctx.chat.listSessions();
    if (sessions.length === 0) {
      return { title: "历史会话", text: "当前没有可恢复的历史会话。" };
    }

    const options = sessions.map((session, index) => ({
      label: `${String(index + 1).padStart(2, "0")} · ${sessionTitle(session)} · ${localDate(session.modified)}`,
      value: session.id,
    }));
    const arg = ctx.args.trim();
    if (arg) {
      const selected = resolveByIndexOrPrefix(sessions, arg, (session) => session.id, "会话");
      if (selected.current) {
        return { title: "历史会话", text: `当前已经位于会话「${sessionTitle(selected)}」。` };
      }
      const resumed = await ctx.chat.resumeSession(selected.id);
      return {
        title: "历史会话 · 已恢复",
        text: `模型 \`${modelValue(resumed.model)}\` · 上下文 ${contextValue(resumed.context)}`,
        fallbackText: [
          `- 会话：${sessionTitle(selected)}`,
          `- 会话 ID：${resumed.id}`,
          `- 模型：${modelValue(resumed.model)}`,
          `- 上下文：${contextValue(resumed.context)}`,
        ].join("\n"),
        interaction: {
          type: "picker",
          action: "session.select",
          placeholder: "选择要恢复的历史会话",
          selectedValue: selected.id,
          options,
          disabled: true,
        },
      };
    }

    const lines = sessions.map((session, index) =>
      `${String(index + 1).padStart(2, " ")}. ${session.current ? "* " : "  "}${sessionTitle(session)} — ${localDate(session.modified)} — ${session.messageCount} 条消息`,
    );
    const current = sessions.find((session) => session.current);
    return {
      title: "历史会话",
      text: "",
      fallbackText: [
        "历史会话（发送 `/resume 序号` 恢复）：",
        ...lines,
      ].join("\n"),
      interaction: {
        type: "picker",
        action: "session.select",
        placeholder: "选择要恢复的历史会话…",
        selectedValue: current?.id,
        options,
      },
    };
  }

  private async handleModelCommand(ctx: CommandContext): Promise<CommandResult> {
    let rawModels: ModelInfo[];
    try {
      rawModels = await ctx.chat.listModels();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/没有可用的?模型/.test(msg)) {
        return {
          title: "切换模型",
          text: "当前没有可用模型。请联系管理员配置全局模型，或使用 `/provider` 接入个人供应商。",
        };
      }
      throw error;
    }
    if (rawModels.length === 0) {
      return {
        title: "切换模型",
        text: "当前没有可用模型。请联系管理员配置全局模型，或使用 `/provider` 接入个人供应商。",
      };
    }

    const models = sortModelsForDisplay(rawModels);
    const rawArgs = ctx.args.trim().split(/\s+/).filter(Boolean);
    const persist = rawArgs.includes("--default");
    const arg = rawArgs.filter((item) => item !== "--default").join(" ");
    let displayModels = models;
    let filterKeyword: string | undefined;

    const buildModelOptions = (list: ModelInfo[], pinCurrent?: string) => {
      let ordered = list;
      if (pinCurrent && list.length > 100) {
        const idx = list.findIndex((model) => modelValue(model) === pinCurrent);
        if (idx >= 100) {
          ordered = [list[idx]!, ...list.slice(0, idx), ...list.slice(idx + 1)];
        }
      }
      return ordered.map((model) => ({
        label: `[${model.provider}] ${model.name || model.id}`,
        value: modelValue(model),
      }));
    };

    if (arg && arg !== "list" && arg !== "current") {
      let selected: ModelInfo | undefined;
      if (/^\d+$/.test(arg)) {
        selected = models[Number(arg) - 1];
        if (!selected) return { title: "切换模型", text: `模型序号超出范围：${arg}。发送 \`/model\` 查看可用模型。` };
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
            return { title: "切换模型", text: `未找到匹配 “${arg}” 的模型。发送 \`/model\` 查看可用模型。` };
          }
        }
      }

      if (selected) {
        const supportsPersist = ctx.chat.capabilities.models.persistentDefault;
        const effectivePersist = persist && supportsPersist;
        if (!selected.current || effectivePersist) {
          selected = await ctx.chat.switchModel(selected.provider, selected.id, effectivePersist);
        }
        const selectedVal = modelValue(selected);
        return {
          title: effectivePersist ? "切换模型 · 已设为默认" : "切换模型 · 已切换",
          text: "",
          fallbackText: [
            `当前模型：${selectedVal}`,
            selected.name && selected.name !== selected.id ? selected.name : undefined,
            effectivePersist
              ? "已保存为个人默认模型。"
              : supportsPersist
                ? `仅当前会话生效（设为个人默认请发 /model ${selectedVal} --default）。`
                : "仅当前会话生效。",
          ].filter(Boolean).join("\n"),
          interaction: {
            type: "picker",
            action: "model.select",
            placeholder: "选择要使用的模型",
            selectedValue: selectedVal,
            options: buildModelOptions(models, selectedVal),
            ...(supportsPersist
              ? {
                  actions: [
                    {
                      label: effectivePersist ? "已设为默认" : "设为默认",
                      action: "model.select.default",
                      value: selectedVal,
                      style: "default" as const,
                      ...(effectivePersist ? { disabled: true } : {}),
                    },
                  ],
                }
              : {}),
          },
        };
      }
    }

    const current = models.find((m) => m.current) ?? models[0]!;
    const selectedInDisplay = displayModels.find((m) => m.current);
    const selectedValue = selectedInDisplay ? modelValue(selectedInDisplay) : undefined;
    const lines = displayModels.map(
      (model, index) =>
        `${String(index + 1).padStart(2, " ")}. ${model.current ? "* " : "  "}${modelValue(model)}${model.name && model.name !== model.id ? ` — ${model.name}` : ""}`,
    );
    const overflowHint = displayModels.length > 100
      ? `共 ${displayModels.length} 个模型，展示前 100 个；可发送 \`/model <关键词>\` 筛选。`
      : "";
    return {
      title: filterKeyword ? `切换模型 · 筛选：${filterKeyword}` : "切换模型",
      text: overflowHint,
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
        selectedValue,
        options: buildModelOptions(displayModels, selectedValue),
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
    freshSession?: boolean,
  ): Promise<CommandResult> {
    const trimmed = text.trim();
    if (!this.isCommand(trimmed)) throw new Error("not a command");
    const { rawName, name, args } = this.parseCommandInvocation(trimmed);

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
      freshSession,
    });
    return def.run({ user, args, chat: runtime, userSpace: this.userSpace, requestContext, conversationScope });
  }
}
