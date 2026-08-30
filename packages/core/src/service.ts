/**
 * ServiceFacade：核心服务门面，渠道/CLI 的统一接入点。
 *
 * 职责：身份解析 → 家目录保障 → 命令/对话分流。
 * 渠道（飞书 Adapter、CLI）只与本类交互，不触碰底层组件。
 */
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
    this.command = new CommandService(this.chat, this.userSpace, this.identity);
    this.admin = new AdminService(this.identity, this.config);
  }

  /**
   * 渠道消息统一入口：身份映射（自动开通）→ 命令分流 → 对话执行。
   * @returns 需要回复给用户的文本
   */
  async handleChannelMessage(
    platform: string,
    platformUserId: string,
    text: string,
    displayName?: string,
  ): Promise<string> {
    const user = await this.identity.resolveOrCreate(platform, platformUserId, displayName);
    await this.userSpace.ensureHome(user.userId);
    return this.handleUserMessage(user, text);
  }

  /** 已解析用户的消息入口（命令或对话） */
  async handleUserMessage(user: UserRecord, text: string): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed) return "（空消息）";

    // 管理命令：需要管理员身份
    if (trimmed.startsWith("/admin")) {
      if (!user.isAdmin) return "无权限：仅管理员可执行管理命令。";
      const args = trimmed.slice("/admin".length);
      return this.admin.execute(args);
    }

    // 用户命令
    if (this.command.isCommand(trimmed)) {
      return (await this.command.execute(user, trimmed)).text;
    }

    // 普通对话
    try {
      return await this.chat.chat(user.userId, trimmed);
    } catch (error) {
      console.error(`[chat] user=${user.userId} error:`, error);
      return `处理消息时出错：${error instanceof Error ? error.message : String(error)}`;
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
