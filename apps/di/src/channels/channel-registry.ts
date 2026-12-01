import type { PlatformAdapter } from "@di/core";
import type { ServiceConfig } from "../config/service-config.js";
import { FeishuAdapter } from "./feishu/feishu-adapter.js";

export interface RegisteredChannel {
  name: string;
  adapter: PlatformAdapter;
}

/** 根据非秘密服务配置和环境变量构造多个渠道实例；凭证存在不会隐式启用。 */
export function createChannelRegistry(config: ServiceConfig, env: NodeJS.ProcessEnv = process.env): RegisteredChannel[] {
  const channels: RegisteredChannel[] = [];
  for (const [instanceId, instance] of Object.entries(config.channels.feishu.instances)) {
    if (!instance.enabled) continue;
    const appId = env[instance.appIdEnv];
    const appSecret = env[instance.appSecretEnv];
    if (!appId || !appSecret) {
      throw new Error(`飞书实例 ${instanceId} 已启用，但缺少 ${instance.appIdEnv} 或 ${instance.appSecretEnv}。`);
    }
    channels.push({
      name: `feishu:${instanceId}`,
      adapter: new FeishuAdapter({
        instanceId,
        appId,
        appSecret,
        groupMode: instance.groupMode,
        replyInThread: instance.replyInThread,
        domain: instance.domain,
      }),
    });
  }
  return channels;
}
