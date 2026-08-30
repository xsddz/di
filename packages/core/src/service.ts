/**
 * ServiceFacade：核心服务门面，渠道/CLI 的统一接入点。
 *
 * 职责：身份解析 → 家目录保障 → 命令/对话分流。
 * 渠道（飞书 Adapter、CLI）只与本类交互，不触碰底层组件。
 */
import type {
  IncomingMessage,
  OutgoingMessage,
  PlatformRequestContext,
} from "./adapter/types.js";
import { AdminService } from "./admin/admin-service.js";
import { ChatService } from "./chat/chat-service.js";
import { CommandService } from "./command/command-service.js";
import { ConfigService } from "./config/config-service.js";
import { IdentityService, type UserRecord } from "./identity/identity-service.js";
import { UserSpace } from "./userspace/user-space.js";
import { resolve } from "node:path";

export interface PiServiceOptions {
  /** 数据根目录；默认 ./data（生产环境建议显式指定，如 /data） */
  dataDir?: string;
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

export class PiService {
  readonly userSpace: UserSpace;
  readonly identity: IdentityService;
  readonly config: ConfigService;
  readonly chat: ChatService;
  readonly command: CommandService;
  readonly admin: AdminService;

  constructor(options: PiServiceOptions = {}) {
    const dataDir = resolve(options.dataDir ?? process.env.PI_SERVICE_DATA_DIR ?? "./data");
    this.userSpace = new UserSpace(dataDir);
    this.identity = new IdentityService(resolve(dataDir, "users.json"));
    this.config = new ConfigService(this.userSpace);
    this.chat = new ChatService(this.userSpace, this.config);
    this.command = new CommandService(this.chat, this.userSpace);
    this.admin = new AdminService(this.identity, this.config);
  }

  /**
   * 渠道消息统一入口：身份映射（自动开通）→ 文本/交互分流。
   * 渠道只上报标准协议对象，不需要了解核心命令的实现方式。
   */
  async handleChannelMessage(
    message: IncomingMessage,
    context?: PlatformRequestContext,
  ): Promise<OutgoingMessage> {
    const user = await this.identity.resolveOrCreate(
      message.platform,
      message.platformUserId,
      message.displayName,
    );
    await this.userSpace.ensureHome(user.userId);

    if (message.type === "interaction") {
      return this.handleInteraction(user, message.action, message.value);
    }
    return this.handleUserMessage(user, message.text, context);
  }

  /** 结构化渠道交互入口；动作名属于核心协议，不属于任何具体渠道 */
  async handleInteraction(
    user: UserRecord,
    action: string,
    value: string,
  ): Promise<OutgoingMessage> {
    switch (action) {
      case "model.select":
        return this.command.execute(user, `/model ${value}`);
      case "session.select":
        return this.command.execute(user, `/resume ${value}`);
      default:
        return {
          title: "不支持的操作",
          text: `无法处理交互动作：${action}`,
        };
    }
  }

  /** 已解析用户的消息入口（命令或对话） */
  async handleUserMessage(
    user: UserRecord,
    text: string,
    context?: PlatformRequestContext,
  ): Promise<OutgoingMessage> {
    const trimmed = text.trim();
    if (!trimmed) {
      return { text: "（空消息）" };
    }

    // 管理命令：需要管理员身份
    if (trimmed.startsWith("/admin")) {
      if (!user.isAdmin) {
        return {
          title: "无权限",
          text: "仅管理员可执行管理命令。",
        };
      }
      const args = trimmed.slice("/admin".length);
      return {
        title: "管理命令",
        text: await this.admin.execute(args),
      };
    }

    // 用户命令
    if (this.command.isCommand(trimmed)) {
      try {
        return await this.command.execute(user, trimmed);
      } catch (error) {
        console.error(`[command] user=${user.userId} error:`, error);
        return {
          title: "命令执行失败",
          text: error instanceof Error ? error.message : String(error),
        };
      }
    }

    // 普通对话
    try {
      const reply = await this.chat.chat(
        user.userId,
        trimmed,
        context?.onProgress
          ? (partialText) =>
              context.onProgress?.({
                text: partialText,
                status: { state: "processing", label: "生成中" },
              }) ?? Promise.resolve()
          : undefined,
      );
      if (reply.aborted) {
        return {
          title: "请求已中止",
          text: reply.text || "当前生成已停止。",
          status: { state: "info", label: "已中止" },
        };
      }
      return {
        title: "AI 助手",
        text: reply.text || "模型没有返回文本内容。",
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
      if (error instanceof Error && error.name === "QueueCancelledError") {
        return {
          title: "请求已取消",
          text: "这条等待中的请求已由 /abort 取消。",
          status: { state: "info", label: "已取消" },
        };
      }
      console.error(`[chat] user=${user.userId} error:`, error);
      return {
        title: "处理失败",
        text: error instanceof Error ? error.message : String(error),
        status: { state: "error", label: "处理失败" },
      };
    }
  }

  /** CLI 便捷方法：获取（或自动开通）本地用户 */
  async getLocalUser(): Promise<UserRecord> {
    return this.identity.resolveOrCreate("local", "local", "Local User");
  }

  async shutdown(): Promise<void> {
    await this.chat.shutdown();
  }
}
