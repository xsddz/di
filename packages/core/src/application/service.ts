/**
 * ServiceFacade：核心服务门面，渠道/CLI 的统一接入点。
 *
 * 职责：身份解析 → 家目录保障 → 命令/对话分流。
 * 渠道（飞书 Adapter、CLI）只与本类交互，不触碰底层组件。
 */
import type {
  ChannelInstanceProfile,
  ConversationScope,
  IncomingAttachment,
  IncomingMessage,
  OutgoingMessage,
  PlatformRequestContext,
} from "../ports/platform/types.js";
import { AdminService } from "./admin-service.js";
import type { AgentBackend } from "../ports/agent/agent-backend.js";
import { BackendError } from "../ports/agent/backend-error.js";
import { CommandService } from "./command-service.js";
import { FileDeliveryService } from "../domain/delivery/file-delivery-service.js";
import { IdentityService, type UserRecord } from "../domain/identity/identity-service.js";
import type { ProviderManagement } from "../ports/provider/provider-management.js";
import type { GlobalModelCatalog } from "../ports/administration/model-catalog.js";
import type { RuntimeAdministration } from "../ports/administration/runtime-administration.js";
import { UserSpace } from "../domain/userspace/user-space.js";
import { basename, extname } from "node:path";
import { randomUUID } from "node:crypto";

export interface DirectAskInput {
  user: UserRecord;
  text: string;
  attachments?: IncomingAttachment[];
  model?: string;
  thinking?: string;
  /** true 时仅使用内存 Session，不落盘 JSONL。 */
  ephemeral?: boolean;
  /** 是否允许执行 `/admin` 管理命令（默认 true；本地控制面普通用户必须显式设为 false）。 */
  allowAdmin?: boolean;
  /** 可选覆盖隔离作用域；默认使用独立 CLI 作用域，不干扰飞书等渠道会话。 */
  conversationScope?: ConversationScope;
  context?: PlatformRequestContext;
}

export interface CoreServiceOptions {
  userSpace: UserSpace;
  identity: IdentityService;
  fileDelivery: FileDeliveryService;
  backend: AgentBackend;
  provider: ProviderManagement;
  globalModels: GlobalModelCatalog;
  runtimeAdministration?: RuntimeAdministration;
  /** 可选：按接入平台与实例 ID 解析角色模板（默认模型、提示词、工具集、初始资源目录）。 */
  resolveInstanceProfile?: (platform: string, channelInstanceId: string) => ChannelInstanceProfile | undefined;
  /** 可选：自定义某渠道实例是否要求首次 `/init <账号名>` 初始化。 */
  requireAccountInit?: (platform: string, channelInstanceId: string) => boolean;
}

const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_BASE64_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4;
const MAX_TOTAL_ATTACHMENT_BYTES = 30 * 1024 * 1024;
const MAX_SHELL_PROGRESS_BYTES = 64 * 1024;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function assertSingleTokenParam(raw: string, label: string): string {
  const value = raw.trim();
  if (!value || /\s/.test(value) || value.startsWith("-")) {
    throw new Error(`${label}参数无效。`);
  }
  return value;
}

function appendBoundedShellSnapshot(current: string, chunk: string): string {
  const combined = current + chunk;
  if (Buffer.byteLength(combined, "utf8") <= MAX_SHELL_PROGRESS_BYTES) return combined;
  const tail = combined.slice(-MAX_SHELL_PROGRESS_BYTES);
  const firstNewline = tail.indexOf("\n");
  return `…（前置输出已折叠）\n${firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail}`;
}

function detectImageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) return "image/webp";
  return undefined;
}

function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

function formatContextUsage(context: {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
} | undefined): string {
  if (!context || context.tokens === null) return "暂不可用";
  const percent = context.percent === null ? "" : `（${context.percent.toFixed(1)}%）`;
  return `${compactTokens(context.tokens)}/${compactTokens(context.contextWindow)}${percent}`;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function formatFencedCodeBlock(content: string, lang = "text"): string {
  const cleaned = stripAnsi(content).replace(/\r\n/g, "\n");
  let maxTicks = 2;
  for (const match of cleaned.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  return `${fence}${lang}\n${cleaned}\n${fence}`;
}

function formatTerminalBlock(command: string, output: string): string {
  const body = output.trimEnd();
  return formatFencedCodeBlock(`$ ${command}\n${body || "（无输出）"}`);
}

function logOperationError(
  operation: "command" | "shell" | "chat" | "attachments" | "admin" | "interaction",
  userId: string,
  error: unknown,
): void {
  if (error instanceof BackendError) {
    console.error(`[${operation}] user=${userId} code=${error.code} message=${error.message}`);
    if (process.env.DI_DEBUG_ERRORS === "1" && error.cause !== undefined) {
      console.error(`[${operation}] debug cause:`, error.cause);
    }
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[${operation}] user=${userId} code=application.unknown message=${message}`);
  if (process.env.DI_DEBUG_ERRORS === "1" && error instanceof Error) {
    console.error(`[${operation}] debug error:`, error);
  }
}

export class CoreService {
  readonly userSpace: UserSpace;
  readonly identity: IdentityService;
  readonly fileDelivery: FileDeliveryService;
  readonly provider: ProviderManagement;
  readonly chat: AgentBackend;
  readonly command: CommandService;
  readonly admin: AdminService;
  private readonly resolveInstanceProfile?: (platform: string, channelInstanceId: string) => ChannelInstanceProfile | undefined;
  private readonly requireAccountInit?: (platform: string, channelInstanceId: string) => boolean;

  constructor(options: CoreServiceOptions) {
    this.userSpace = options.userSpace;
    this.identity = options.identity;
    this.fileDelivery = options.fileDelivery;
    this.provider = options.provider;
    this.chat = options.backend;
    this.command = new CommandService(
      this.chat,
      this.userSpace,
      this.provider,
      this.fileDelivery,
      options.globalModels,
    );
    this.admin = new AdminService(this.identity, options.globalModels, options.runtimeAdministration);
    this.resolveInstanceProfile = options.resolveInstanceProfile;
    this.requireAccountInit = options.requireAccountInit;
  }

  /**
   * 渠道消息统一入口：身份映射（自动开通）→ 文本/交互分流。
   * 渠道只上报标准协议对象，不需要了解核心命令的实现方式。
   */
  async handleChannelMessage(
    message: IncomingMessage,
    context?: PlatformRequestContext,
  ): Promise<OutgoingMessage> {
    const instanceId = message.channelInstanceId;
    const resolved = await this.identity.resolveIdentityOrCreate(
      message.platform,
      instanceId,
      message.platformUserId,
      message.displayName,
    );
    const user = resolved.user;
    if (user.status === "disabled") {
      return { title: "账号已禁用", text: "当前账号已被管理员禁用。如有疑问，请联系服务管理员。" };
    }
    const profile = this.resolveInstanceProfile?.(message.platform, instanceId);
    const requiresAccountInit =
      profile?.requireAccountInit ??
      message.requireAccountInit ??
      (this.requireAccountInit
        ? this.requireAccountInit(message.platform, instanceId)
        : message.platform === "feishu");
    if (requiresAccountInit && !resolved.identity.accountName) {
      const text = message.type === "text" ? message.text.trim() : "";
      const match = text.match(/^\/init\s+(.+)$/iu);
      if (!match) {
        return {
          title: "初始化账号",
          text: "首次使用，请发送 `/init 账号名称` 完成初始化。账号名称在当前接入应用内唯一，例如：`/init alice`。",
        };
      }
      try {
        const initialized = await this.identity.initializeAccount(
          message.platform,
          instanceId,
          message.platformUserId,
          match[1]!,
        );
        await this.userSpace.ensureHome(initialized.user.userId);
        if (profile) await this.userSpace.applyInstanceProfile(initialized.user.userId, profile);
        let defaultModelText: string | undefined;
        let hasSoulCommand = false;
        const canQueryModels = this.chat.capabilities.models.selection;
        const canQueryPrompts = this.chat.capabilities.resources.promptTemplates;
        if (canQueryModels || canQueryPrompts) {
          try {
            const runtime = await this.chat.openUserRuntime({
              userId: initialized.user.userId,
              workspaceDir: this.userSpace.workspace(initialized.user.userId),
              agentDir: this.userSpace.agentDir(initialized.user.userId),
              conversationScope: message.conversationScope,
              preferredDefaultModel: profile?.defaultModel,
            });
            if (canQueryModels) {
              try {
                const models = await runtime.listModels();
                const active = models.find((m) => m.current) ?? models[0];
                if (active) defaultModelText = `${active.provider}/${active.id}`;
              } catch {
                // 尚未配置全局模型时忽略，不阻断 /soul 检测与初始化
              }
            }
            if (canQueryPrompts) {
              hasSoulCommand = await runtime.hasResourceCommand("soul").catch(() => false);
            }
          } catch {
            // runtime 初始化异常不阻断账号开通
          }
        }
        const guideHint = hasSoulCommand
          ? "发送 `/help` 查看命令，发送 `/soul` 定制助手人格与记忆；不清楚怎么用时直接问我即可。"
          : "发送 `/help` 查看命令；不清楚怎么用时直接问我即可。";
        const plainGuideHint = hasSoulCommand
          ? "发送 /help 查看命令，发送 /soul 定制助手人格与记忆；不清楚怎么用时直接问我即可。"
          : "发送 /help 查看命令；不清楚怎么用时直接问我即可。";
        return {
          title: "初始化完成",
          text: [
            `账号 \`${initialized.identity.accountName}\` 已创建，直接发消息即可对话。`,
            defaultModelText
              ? `默认模型 \`${defaultModelText}\``
              : "尚未配置默认模型，可联系管理员配置或发送 `/provider` 自行接入。",
            "",
            "---",
            "",
            guideHint,
          ].join("\n"),
          fallbackText: [
            `账号 ${initialized.identity.accountName} 已创建，可以开始使用。`,
            defaultModelText
              ? `默认模型：${defaultModelText}`
              : "尚未配置默认模型，可联系管理员配置或发送 /provider 自行接入。",
            plainGuideHint,
          ].join("\n"),
        };
      } catch (error) {
        return {
          title: "初始化失败",
          text: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (
      requiresAccountInit &&
      resolved.identity.accountName &&
      message.type === "text" &&
      /^\/init(?:\s|$)/iu.test(message.text.trim())
    ) {
      return {
        title: "账号已初始化",
        text: `当前账号已完成初始化（账号名称：${resolved.identity.accountName}），无需重复执行 /init，直接发送消息即可使用。如需改名或重新初始化，请联系管理员执行 di admin user rename / unbind。`,
      };
    }
    await this.userSpace.ensureHome(user.userId);
    if (profile || this.resolveInstanceProfile) {
      await this.userSpace.applyInstanceProfile(user.userId, profile);
    }

    const preferredDefaultModel = profile?.defaultModel;
    const browserEnabled = profile?.browserEnabled;
    if (message.type === "interaction") {
      return this.handleInteraction(user, message.action, message.value, context, message.conversationScope, preferredDefaultModel);
    }
    if (message.type === "attachment") {
      return this.handleAttachments(
        user,
        message.attachments,
        message.text,
        context,
        message.conversationScope,
        preferredDefaultModel,
        undefined,
        undefined,
        undefined,
        browserEnabled,
      );
    }
    return this.handleUserMessage(
      user,
      message.text,
      context,
      message.conversationScope,
      preferredDefaultModel,
      undefined,
      undefined,
      true,
      browserEnabled,
    );
  }

  /** 附件只落入当前用户 workspace/inbox，并将图片作为模型原生图片输入 */
  async handleAttachments(
    user: UserRecord,
    attachments: IncomingAttachment[],
    text?: string,
    context?: PlatformRequestContext,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
    ephemeral?: boolean,
    freshSession?: boolean,
    onRuntimeWillOpen?: () => void,
    browserEnabled?: boolean,
  ): Promise<OutgoingMessage> {
    if (attachments.length === 0) return { title: "附件处理失败", text: "消息中没有可用附件。" };
    if (attachments.length > MAX_ATTACHMENTS) {
      return { title: "附件处理失败", text: `一次最多处理 ${MAX_ATTACHMENTS} 个附件。` };
    }

    const validated: Array<{ attachment: IncomingAttachment; data: Buffer }> = [];
    let totalBytes = 0;
    for (const attachment of attachments) {
      if (
        !Number.isInteger(attachment.size) ||
        attachment.size < 0 ||
        attachment.size > MAX_ATTACHMENT_BYTES ||
        attachment.data.length > MAX_ATTACHMENT_BASE64_CHARS
      ) {
        return { title: "附件处理失败", text: `附件 ${attachment.name} 超过 20 MiB 限制。` };
      }
      if (attachment.type === "image" && !SUPPORTED_IMAGE_MIME_TYPES.has(attachment.mimeType)) {
        return { title: "附件处理失败", text: `图片 ${attachment.name} 格式不受支持。` };
      }
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(attachment.data)) {
        return { title: "附件处理失败", text: `附件 ${attachment.name} 的 base64 数据无效。` };
      }
      const data = Buffer.from(attachment.data, "base64");
      if (data.length !== attachment.size) {
        return { title: "附件处理失败", text: `附件 ${attachment.name} 内容不完整。` };
      }
      if (attachment.type === "image" && detectImageMime(data) !== attachment.mimeType) {
        return { title: "附件处理失败", text: `图片 ${attachment.name} 的内容与格式声明不一致。` };
      }
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        return { title: "附件处理失败", text: "本条消息的附件总大小超过 30 MiB 限制。" };
      }
      validated.push({ attachment, data });
    }

    const saved: Array<{ attachment: IncomingAttachment; path: string }> = [];
    try {
      for (const { attachment, data } of validated) {
        const safeName = this.safeAttachmentName(attachment.name, attachment.type);
        const filename = `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`;
        const path = await this.userSpace.writeInboxFile(user.userId, filename, data);
        saved.push({ attachment, path });
      }
    } catch (error) {
      logOperationError("attachments", user.userId, error);
      return {
        title: "附件处理失败",
        text: error instanceof Error ? error.message : String(error),
      };
    }

    const supportsNativeImages = this.chat.capabilities.conversation.images;
    const hasImages = saved.some((item) => item.attachment.type === "image");
    const paths = saved.map((item) => `- ${item.attachment.name}: ${item.path}`).join("\n");
    const prompt = [
      text?.trim() || "请分析我发送的附件，并给出简洁结论。",
      "",
      "附件已保存到当前用户工作区：",
      paths,
      ...(hasImages && !supportsNativeImages
        ? ["（当前 Agent Backend 不支持原生图片输入，图片仅保存在上述路径中。）"]
        : []),
      "请仅在需要时使用工具读取这些路径。",
    ].join("\n");
    const images = supportsNativeImages
      ? saved
          .filter((item) => item.attachment.type === "image")
          .map((item) => ({
            type: "image" as const,
            data: item.attachment.data,
            mimeType: item.attachment.mimeType,
          }))
      : undefined;

    onRuntimeWillOpen?.();
    return this.handleChat(
      user,
      prompt,
      context,
      images,
      false,
      conversationScope,
      preferredDefaultModel,
      ephemeral,
      freshSession,
      browserEnabled,
    );
  }

  private safeAttachmentName(name: string, type: "image" | "file"): string {
    const raw = basename(name || (type === "image" ? "image" : "file"));
    const extension = extname(raw).slice(0, 16);
    const stem = raw.slice(0, Math.max(0, raw.length - extension.length));
    const safeStem = stem
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}._-]+/gu, "_")
      .replace(/^\.+/, "")
      .slice(0, 80) || (type === "image" ? "image" : "file");
    const safeExtension = extension.replace(/[^A-Za-z0-9.]/g, "").slice(0, 16);
    return `${safeStem}${safeExtension}`;
  }

  /** 结构化渠道交互入口；动作名属于核心协议，不属于任何具体渠道 */
  async handleInteraction(
    user: UserRecord,
    action: string,
    value: string,
    context?: PlatformRequestContext,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
  ): Promise<OutgoingMessage> {
    const execute = (command: string, commandContext?: PlatformRequestContext) =>
      this.command.execute(user, command, commandContext, conversationScope, preferredDefaultModel);
    try {
      switch (action) {
        case "chat.abort": {
          if (!this.chat.capabilities.conversation.abort) {
            return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持中止请求。` };
          }
          const runtime = await this.chat.openUserRuntime({
            userId: user.userId,
            workspaceDir: this.userSpace.workspace(user.userId),
            agentDir: this.userSpace.agentDir(user.userId),
            conversationScope,
            preferredDefaultModel,
          });
          const aborted = await runtime.abort();
          if (aborted.aborted) {
            return {
              title: "中止请求",
              text: "已发送停止信号。",
              suppressUpdate: true,
            };
          }
          return {
            title: "中止请求",
            text: aborted.clearedQueuedRequests
              ? "当前没有生成中的请求；已取消尚未开始的等待请求。"
              : "当前没有正在生成或等待中的请求。",
          };
        }
        case "command.help":
          return await execute("/help");
        case "session.info":
          return await execute("/session");
        case "session.resume.picker":
          return await execute("/resume");
        case "settings.open":
          return await execute("/settings");
        case "model.picker":
          return await execute("/model");
        case "model.select": {
          const ref = assertSingleTokenParam(value, "模型");
          return await execute(`/model ${ref}`);
        }
        case "model.select.default": {
          const ref = assertSingleTokenParam(value, "模型");
          return await execute(`/model ${ref} --default`);
        }
        case "session.select": {
          const sessionId = assertSingleTokenParam(value, "会话 ID");
          return await execute(`/resume ${sessionId}`);
        }
        case "session.fork": {
          const entryId = assertSingleTokenParam(value, "分叉节点");
          return await execute(`/fork ${entryId}`);
        }
        case "session.tree": {
          const entryId = assertSingleTokenParam(value, "会话树节点");
          return await execute(`/tree ${entryId}`);
        }
        case "session.tree.confirm": {
          const separator = value.lastIndexOf("|");
          if (separator <= 0) return { title: "不支持的操作", text: "会话树选择参数无效。" };
          const entryId = assertSingleTokenParam(value.slice(0, separator), "会话树节点");
          const mode = value.slice(separator + 1).trim();
          if (mode !== "summarize" && mode !== "no-summary") {
            return { title: "不支持的操作", text: "会话树切换模式无效。" };
          }
          return await execute(`/tree ${entryId} ${mode}`, context);
        }
        case "session.import.select":
          return await this.command.promptImportSelection(user, value, conversationScope, preferredDefaultModel);
        case "session.import.confirm":
          return await this.command.confirmPendingImport(user, value, conversationScope, preferredDefaultModel);
        case "session.import.cancel": {
          const cancelledPath = this.command.cancelPendingImport(user.userId, value);
          if (!cancelledPath) {
            return { title: "导入会话", text: "导入确认请求不存在或已过期。" };
          }
          return {
            title: "导入会话 · 已取消",
            text: `\`${cancelledPath}\``,
            fallbackText: "已取消导入。",
            interaction: {
              type: "confirmation",
              confirmAction: "session.import.confirm",
              cancelAction: "session.import.cancel",
              token: value,
              confirmLabel: "确认导入",
              cancelLabel: "已取消",
              disabled: true,
            },
          };
        }
        case "file.delivery.confirm": {
          try {
            await context?.onProgress?.({
              text: "正在校验并发送文件…",
              status: { state: "processing", label: "发送中" },
            }).catch(() => undefined);
            const attachment = await this.fileDelivery.confirm(user.userId, value);
            return {
              title: "发送文件 · 已发送",
              text: `\`${attachment.name}\``,
              fallbackText: `已发送：${attachment.name}`,
              attachments: [attachment],
              interaction: {
                type: "confirmation",
                confirmAction: "file.delivery.confirm",
                cancelAction: "file.delivery.cancel",
                token: value,
                confirmLabel: "已发送",
                cancelLabel: "取消",
                disabled: true,
              },
            };
          } catch (error) {
            return {
              title: "文件发送失败",
              text: error instanceof Error ? error.message : String(error),
              status: { state: "error", label: "发送失败" },
            };
          }
        }
        case "file.delivery.cancel": {
          const cancelled = this.fileDelivery.cancel(user.userId, value);
          if (!cancelled) {
            return { title: "发送文件", text: "文件发送请求不存在或已过期。" };
          }
          return {
            title: "发送文件 · 已取消",
            text: "已取消发送。",
            interaction: {
              type: "confirmation",
              confirmAction: "file.delivery.confirm",
              cancelAction: "file.delivery.cancel",
              token: value,
              confirmLabel: "发送文件",
              cancelLabel: "已取消",
              disabled: true,
            },
          };
        }
        case "thinking.picker":
          return await execute("/thinking");
        case "thinking.select": {
          const level = assertSingleTokenParam(value, "思考等级");
          return await execute(`/thinking ${level}`);
        }
        case "thinking.select.default": {
          const level = assertSingleTokenParam(value, "思考等级");
          return await execute(`/thinking ${level} --default`);
        }
        case "settings.toggle": {
          const separator = value.lastIndexOf("|");
          if (separator <= 0) return { title: "不支持的操作", text: "设置参数无效。" };
          const key = assertSingleTokenParam(value.slice(0, separator), "设置项");
          const state = value.slice(separator + 1).trim().toLowerCase();
          if (state !== "on" && state !== "off") {
            return { title: "不支持的操作", text: "设置状态参数无效。" };
          }
          return await execute(`/settings ${key} ${state}`);
        }
        case "models.scope.save": {
          let selected: string[];
          try {
            const parsed = JSON.parse(value) as unknown;
            if (!Array.isArray(parsed)) throw new Error("not array");
            selected = parsed.map((item) => String(item));
          } catch {
            return { title: "参数无效", text: "常用模型列表参数无效。" };
          }
          return await this.command.applyScopedModelsBatch(user, selected, conversationScope, preferredDefaultModel);
        }
        case "models.scope.toggle": {
          if (value.startsWith("__page__:")) {
            const page = value.slice(9).trim();
            if (!/^\d+$/.test(page)) return { title: "参数无效", text: "分页页码无效。" };
            return await execute(`/scoped-models page ${page}`);
          }
          if (value === "__save__") return await execute("/scoped-models save");
          if (value === "__reset_save__") return await execute("/scoped-models reset --save");
          const ref = assertSingleTokenParam(value, "模型标识");
          return await execute(`/scoped-models toggle ${ref}`);
        }
        case "provider.auth.picker":
          return await execute("/provider auth", context);
        case "provider.logout.picker":
          return await execute("/provider logout");
        case "provider.auth.select": {
          const providerId = assertSingleTokenParam(value, "供应商");
          return await execute(`/provider auth ${providerId}`, context);
        }
        case "provider.logout.inline":
          return await this.command.handleProviderInlineLogout(
            user,
            assertSingleTokenParam(value, "供应商"),
            conversationScope,
            preferredDefaultModel,
          );
        case "provider.remove.inline":
          return await this.command.handleProviderInlineRemove(
            user,
            assertSingleTokenParam(value, "供应商"),
            conversationScope,
            preferredDefaultModel,
          );
        case "provider.reset.inline":
          return await this.command.handleProviderInlineReset(
            user,
            assertSingleTokenParam(value, "供应商"),
            conversationScope,
            preferredDefaultModel,
          );
        case "provider.logout.select": {
          const providerId = assertSingleTokenParam(value, "供应商");
          return await execute(`/provider logout ${providerId}`);
        }
        case "provider.logout.confirm": {
          const providerId = assertSingleTokenParam(value, "供应商");
          return await execute(`/provider logout ${providerId} --confirm`);
        }
        case "provider.logout.cancel":
          return {
            title: "退出登录 · 已取消",
            text: "已取消退出登录。",
            interaction: {
              type: "confirmation",
              confirmAction: "provider.logout.confirm",
              cancelAction: "provider.logout.cancel",
              token: value,
              confirmLabel: "确认退出",
              cancelLabel: "已取消",
              disabled: true,
            },
          };
        case "provider.remove.confirm": {
          const providerId = assertSingleTokenParam(value, "供应商");
          return await execute(`/provider remove ${providerId} --confirm`);
        }
        case "provider.remove.cancel":
          return {
            title: "删除供应商 · 已取消",
            text: "已取消删除供应商。",
            interaction: {
              type: "confirmation",
              confirmAction: "provider.remove.confirm",
              cancelAction: "provider.remove.cancel",
              token: value,
              confirmLabel: "确认删除",
              cancelLabel: "已取消",
              disabled: true,
            },
          };
        case "provider.reset.confirm": {
          const providerId = assertSingleTokenParam(value, "供应商");
          return await execute(`/provider reset ${providerId} --confirm`);
        }
        case "provider.reset.cancel":
          return {
            title: "重置供应商 · 已取消",
            text: "已取消重置供应商。",
            interaction: {
              type: "confirmation",
              confirmAction: "provider.reset.confirm",
              cancelAction: "provider.reset.cancel",
              token: value,
              confirmLabel: "确认重置",
              cancelLabel: "已取消",
              disabled: true,
            },
          };
        case "provider.protocol": {
          const separator = value.lastIndexOf("|");
          if (separator <= 0) return { title: "不支持的操作", text: "供应商协议选择参数无效。" };
          const token = assertSingleTokenParam(value.slice(0, separator), "草案 token");
          const protocol = assertSingleTokenParam(value.slice(separator + 1), "协议");
          return await execute(`/provider protocol ${token} ${protocol}`);
        }
        case "provider.save": {
          const token = assertSingleTokenParam(value, "草案 token");
          return await execute(`/provider save ${token}`, context);
        }
        case "provider.cancel": {
          const token = assertSingleTokenParam(value, "草案 token");
          return await execute(`/provider cancel ${token}`);
        }
        default:
          return {
            title: "不支持的操作",
            text: `无法处理交互动作：${action}`,
          };
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (
        (error instanceof BackendError && error.code === "operation.aborted") ||
        /已取消认证/.test(errMsg)
      ) {
        return {
          title: "已取消认证",
          text: errMsg || "已取消本次认证流程。",
          status: { state: "info", label: "已取消" },
        };
      }
      logOperationError("interaction", user.userId, error);
      return {
        title: "操作失败",
        text: errMsg,
        status: { state: "error", label: "操作失败" },
      };
    }
  }

  /** 已解析用户的消息入口（命令或对话） */
  async handleUserMessage(
    user: UserRecord,
    text: string,
    context?: PlatformRequestContext,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
    ephemeral?: boolean,
    freshSession?: boolean,
    allowAdmin = true,
    browserEnabled?: boolean,
  ): Promise<OutgoingMessage> {
    const trimmed = text.trim();
    if (!trimmed) {
      return { text: "（空消息）" };
    }

    // 直接 Shell：! 把结果加入后续模型上下文，!! 记录但从模型上下文排除。
    if (trimmed.startsWith("!") && (trimmed.startsWith("!!") ? trimmed.slice(2) : trimmed.slice(1)).trim()) {
      return this.handleDirectShell(user, trimmed, context, conversationScope, preferredDefaultModel, ephemeral, freshSession);
    }

    // 管理命令：需要管理员身份且当前入口允许执行管理命令（严格词边界，避免误截 /admin-* 扩展命令）
    if (/^\/admin(?:\s|$)/i.test(trimmed)) {
      if (!allowAdmin) {
        return {
          title: "无权限",
          text: "安全限制：当前本地控制面会话不允许执行 `/admin` 管理命令，请使用受信任管理员入口或 `sudo di admin`。",
          status: { state: "error", label: "无权限" },
        };
      }
      if (!user.isAdmin) {
        return {
          title: "无权限",
          text: "仅管理员可执行管理命令。",
        };
      }
      const args = trimmed.slice("/admin".length);
      try {
        const output = await this.admin.execute(args);
        return {
          title: "管理命令",
          text: formatFencedCodeBlock(output),
          fallbackText: output,
        };
      } catch (error) {
        logOperationError("admin", user.userId, error);
        return {
          title: "管理命令执行失败",
          text: error instanceof Error ? error.message : String(error),
        };
      }
    }

    // DI 已接通的内置命令优先；未命中时只允许 pi runtime 已注册的模板/Skill/Extension。
    if (this.command.isCommand(trimmed)) {
      try {
        if (this.command.hasCommand(trimmed)) {
          return await this.command.execute(user, trimmed, context, conversationScope, preferredDefaultModel, ephemeral, freshSession);
        }
        const body = trimmed.slice(1);
        const splitIdx = body.search(/\s/);
        const commandName = (splitIdx === -1 ? body : body.slice(0, splitIdx)).toLowerCase();
        const runtime = await this.chat.openUserRuntime({
          userId: user.userId,
          workspaceDir: this.userSpace.workspace(user.userId),
          agentDir: this.userSpace.agentDir(user.userId),
          conversationScope,
          preferredDefaultModel,
          ephemeral,
          freshSession,
          ...(browserEnabled !== undefined ? { browserEnabled } : {}),
        });
        if (await runtime.hasResourceCommand(commandName)) {
          return this.handleChat(
            user,
            trimmed,
            context,
            undefined,
            true,
            conversationScope,
            preferredDefaultModel,
            ephemeral,
            freshSession,
            browserEnabled,
          );
        }
        return {
          title: "未知命令",
          text: `未知命令 /${commandName}。发送 /help 查看可用命令。`,
        };
      } catch (error) {
        logOperationError("command", user.userId, error);
        return {
          title: "命令执行失败",
          text: error instanceof Error ? error.message : String(error),
        };
      }
    }

    return this.handleChat(
      user,
      trimmed,
      context,
      undefined,
      false,
      conversationScope,
      preferredDefaultModel,
      ephemeral,
      freshSession,
      browserEnabled,
    );
  }

  /**
   * 统一的独立任务执行入口（供 `di ask` 经本地控制面或独立进程复用）：
   * - 遵守目标用户的隔离边界（含 os-user 降权 Worker 与零密钥代理）；
   * - 严格校验 --model 与 --thinking，不静默回退默认模型；
   * - 使用独立 CLI 会话作用域并在结束时释放 scope handle，既不污染飞书会话，
   *   也保证每次独立 ask 拥有干净的新会话，同时保留热 Worker 进程。
   */
  async executeAsk(input: DirectAskInput): Promise<OutgoingMessage> {
    const { user } = input;
    if (user.status === "disabled") {
      return {
        title: "账号已禁用",
        text: "当前账号已被管理员禁用。如有疑问，请联系服务管理员。",
        status: { state: "error", label: "账号已禁用" },
      };
    }

    await this.userSpace.ensureHome(user.userId);
    const ownsScope = !input.conversationScope;
    const scope: ConversationScope =
      input.conversationScope ??
      (input.ephemeral
        ? { kind: "direct", id: `cli-ephemeral:${randomUUID()}` }
        : { kind: "direct", id: `cli:${randomUUID()}` });
    const freshSession = ownsScope && !input.ephemeral;
    let openedScope = false;

    try {
      if (input.model?.trim()) {
        const requested = input.model.trim();
        if (/\s/.test(requested) || requested === "--default") {
          throw new Error("`--model` 仅接受单个模型标识（例如 provider/model），不允许附带额外参数。");
        }
        if (this.command.canExecuteCommand("/model")) {
          openedScope = true;
        }
        const configured = await this.command.execute(user, `/model ${requested}`, undefined, scope, undefined, input.ephemeral, freshSession);
        const switched = Boolean(configured.title?.includes("已切换") || configured.title?.includes("已设为默认"));
        if (!switched) {
          if (configured.interaction?.type === "picker" && configured.interaction.options.length > 0) {
            const candidates = configured.interaction.options.slice(0, 10).map((opt) => `- ${opt.value}`).join("\n");
            const suffix = configured.interaction.options.length > 10
              ? `\n…共匹配 ${configured.interaction.options.length} 个模型`
              : "";
            throw new Error(`模型关键词 “${requested}” 匹配到多个模型，请指定完整 provider/model：\n${candidates}${suffix}`);
          }
          throw new Error(configured.text || configured.fallbackText || "模型切换失败。");
        }
      }

      if (input.thinking?.trim()) {
        const requested = input.thinking.trim();
        if (/\s/.test(requested) || requested === "--default") {
          throw new Error("`--thinking` 仅接受单个思考等级名称，不允许附带额外参数。");
        }
        if (this.command.canExecuteCommand("/thinking")) {
          openedScope = true;
        }
        const configured = await this.command.execute(user, `/thinking ${requested}`, undefined, scope, undefined, input.ephemeral, freshSession);
        const switched = Boolean(configured.title?.includes("已切换") || configured.title?.includes("已设为默认"));
        if (!switched) {
          throw new Error(configured.text || configured.fallbackText || "思考等级切换失败。");
        }
      }

      if (input.attachments && input.attachments.length > 0) {
        return await this.handleAttachments(
          user,
          input.attachments,
          input.text,
          input.context,
          scope,
          undefined,
          input.ephemeral,
          freshSession,
          () => {
            openedScope = true;
          },
        );
      }

      const trimmed = input.text.trim();
      const willOpenRuntime = Boolean(trimmed) && !/^\/admin(?:\s|$)/i.test(trimmed) && (
        !this.command.isCommand(trimmed) ||
        !this.command.hasCommand(trimmed) ||
        this.command.canExecuteCommand(trimmed)
      );
      if (willOpenRuntime) {
        openedScope = true;
      }
      return await this.handleUserMessage(
        user,
        input.text,
        input.context,
        scope,
        undefined,
        input.ephemeral,
        freshSession,
        input.allowAdmin ?? true,
      );
    } finally {
      if (ownsScope && openedScope) {
        try {
          const runtime = await this.chat.openUserRuntime({
            userId: user.userId,
            workspaceDir: this.userSpace.workspace(user.userId),
            agentDir: this.userSpace.agentDir(user.userId),
            conversationScope: scope,
            ephemeral: input.ephemeral,
            freshSession,
          });
          await runtime.dispose();
        } catch {
          // 释放独立任务 scope handle 失败不影响主结果
        }
      }
    }
  }

  private async handleDirectShell(
    user: UserRecord,
    input: string,
    context?: PlatformRequestContext,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
    ephemeral?: boolean,
    freshSession?: boolean,
  ): Promise<OutgoingMessage> {
    const excludeFromContext = input.startsWith("!!");
    const command = input.slice(excludeFromContext ? 2 : 1).trim();
    try {
      if (!this.chat.capabilities.conversation.directShell) {
        return { title: "能力不支持", text: `当前 Agent Backend（${this.chat.id}）不支持直接 Shell。` };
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
      let snapshot = "";
      const stopInteraction = runtime.capabilities.conversation.abort
        ? {
            type: "actions" as const,
            buttons: [{ label: "停止", action: "chat.abort", value: "abort", style: "default" as const }],
          }
        : undefined;
      const result = await runtime.executeShell(command, excludeFromContext, context?.onProgress
        ? async (chunk) => {
            snapshot = appendBoundedShellSnapshot(snapshot, chunk);
            await context.onProgress?.({
              text: formatTerminalBlock(command, snapshot.trimEnd() || "（等待输出…）"),
              status: { state: "processing", label: "执行中" },
              ...(stopInteraction ? { interaction: stopInteraction } : {}),
            }).catch(() => undefined);
          }
        : undefined);
      const rawOutput = [
        result.output.trimEnd() || "（无输出）",
        result.truncated ? "[输出已截断]" : "",
      ].filter(Boolean).join("\n");
      const status = result.cancelled
        ? { state: "info" as const, label: "已取消", ...(excludeFromContext ? { detail: "仅展示" } : {}) }
        : result.exitCode === undefined
          ? { state: "error" as const, label: "异常终止", ...(excludeFromContext ? { detail: "仅展示" } : {}) }
          : result.exitCode === 0
            ? { state: "success" as const, label: "已完成", ...(excludeFromContext ? { detail: "仅展示" } : {}) }
            : { state: "error" as const, label: `退出 ${result.exitCode}`, ...(excludeFromContext ? { detail: "仅展示" } : {}) };
      return {
        title: excludeFromContext ? "Shell（不进入模型上下文）" : "Shell",
        text: formatTerminalBlock(command, rawOutput),
        fallbackText: rawOutput,
        status,
      };
    } catch (error) {
      logOperationError("shell", user.userId, error);
      return { title: "Shell 执行失败", text: error instanceof Error ? error.message : String(error) };
    }
  }

  private async handleChat(
    user: UserRecord,
    prompt: string,
    context?: PlatformRequestContext,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
    expandPromptTemplates = false,
    conversationScope?: ConversationScope,
    preferredDefaultModel?: string,
    ephemeral?: boolean,
    freshSession?: boolean,
    browserEnabled?: boolean,
  ): Promise<OutgoingMessage> {
    try {
      const runtime = await this.chat.openUserRuntime({
        userId: user.userId,
        workspaceDir: this.userSpace.workspace(user.userId),
        agentDir: this.userSpace.agentDir(user.userId),
        conversationScope,
        preferredDefaultModel,
        ephemeral,
        freshSession,
        ...(browserEnabled !== undefined ? { browserEnabled } : {}),
      });
      const stopInteraction = runtime.capabilities.conversation.abort
        ? {
            type: "actions" as const,
            buttons: [{ label: "停止", action: "chat.abort", value: "abort", style: "default" as const }],
          }
        : undefined;
      const reply = await runtime.chat(
        prompt,
        context?.onProgress
          ? (partialText, meta) =>
              context.onProgress?.({
                text: partialText,
                status: {
                  state: "processing",
                  label: meta?.label || "生成中",
                  ...(meta?.detail ? { detail: meta.detail } : {}),
                },
                ...(stopInteraction ? { interaction: stopInteraction } : {}),
              }) ?? Promise.resolve()
          : undefined,
        images,
        expandPromptTemplates,
      );
      if (reply.aborted) {
        return {
          title: "请求已中止",
          text: reply.text || "已停止生成。",
          status: { state: "info", label: "已中止" },
        };
      }
      if (!reply.generatedAssistant && expandPromptTemplates) {
        return {
          title: "命令已执行",
          text: "命令已完成，没有产生新的模型回复。",
        };
      }
      return {
        title: "AI 助手",
        text: reply.fileDelivery
          ? [
              reply.text || "文件已准备发送。",
              "",
              `准备发送：${reply.fileDelivery.relativePath}`,
            ].join("\n")
          : reply.text || "模型没有返回文本内容。",
        fallbackText: reply.fileDelivery
          ? [
              reply.text || "文件已准备发送。",
              "",
              `准备发送：${reply.fileDelivery.relativePath}`,
              "当前文本客户端不支持文件发送确认，请在支持确认交互的渠道中操作。",
            ].join("\n")
          : undefined,
        interaction: reply.fileDelivery
          ? {
              type: "confirmation",
              confirmAction: "file.delivery.confirm",
              cancelAction: "file.delivery.cancel",
              token: reply.fileDelivery.token,
              confirmLabel: "发送文件",
              cancelLabel: "取消",
              confirmTitle: "确认发送文件",
              confirmText: "确认将此文件发送到当前会话？",
            }
          : undefined,
        status: {
          state: "success",
          label: "已完成",
          fields: [
            { label: "模型", value: `${reply.model.provider}/${reply.model.id}` },
            { label: "上下文", value: formatContextUsage(reply.context) },
          ],
        },
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "operation.aborted") {
        return {
          title: "请求已取消",
          text: "这条等待中的请求已由 /abort 取消。",
          status: { state: "info", label: "已取消" },
        };
      }
      logOperationError("chat", user.userId, error);
      return {
        title: "处理失败",
        text: error instanceof Error ? error.message : String(error),
        status: { state: "error", label: "处理失败" },
      };
    }
  }

  /** CLI 便捷方法：获取（或自动开通）本地用户 */
  async getLocalUser(): Promise<UserRecord> {
    return (await this.identity.resolveIdentityOrCreate("local", "cli", "local", "Local User")).user;
  }

  async shutdown(): Promise<void> {
    await this.chat.shutdown();
  }
}
