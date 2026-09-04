import type { PlatformAdapter } from "@di/core";
import type { ServiceConfig } from "../config/service-config.js";
import { FeishuAdapter } from "./feishu/feishu-adapter.js";

export interface RegisteredChannel {
  name: string;
  adapter: PlatformAdapter;
}

export interface ChannelSecrets {
  feishuAppId?: string;
  feishuAppSecret?: string;
}

/** 根据非秘密服务配置与独立秘密来源构造渠道；凭证存在不会隐式启用渠道。 */
export function createChannelRegistry(config: ServiceConfig, secrets: ChannelSecrets): RegisteredChannel[] {
  const channels: RegisteredChannel[] = [];
  if (config.channels.feishu.enabled) {
    if (!secrets.feishuAppId || !secrets.feishuAppSecret) {
      throw new Error("飞书渠道已启用，但缺少 FEISHU_APP_ID 或 FEISHU_APP_SECRET。");
    }
    channels.push({
      name: "feishu",
      adapter: new FeishuAdapter({
        appId: secrets.feishuAppId,
        appSecret: secrets.feishuAppSecret,
        groupMode: config.channels.feishu.groupMode,
        replyInThread: config.channels.feishu.replyInThread,
      }),
    });
  }
  return channels;
}
