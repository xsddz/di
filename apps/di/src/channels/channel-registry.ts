import { createHash } from "node:crypto";
import type { PlatformAdapter } from "@di/core";
import type { ServiceConfig } from "../config/service-config.js";
import { FeishuAdapter } from "./feishu/feishu-adapter.js";

export interface RegisteredChannel {
  name: string;
  /** 实例连接配置与凭据的不可逆摘要，用于 SIGHUP 增量热重载判断是否需要重建连接。 */
  signature: string;
  adapter: PlatformAdapter;
}

function instanceSignature(payload: {
  instanceId: string;
  appId: string;
  appSecret: string;
  groupMode: string;
  replyInThread: boolean;
  domain: string;
}): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

/** 根据非秘密服务配置和环境变量构造多个渠道实例；凭证存在不会隐式启用。 */
export function createChannelRegistry(config: ServiceConfig, env: NodeJS.ProcessEnv = process.env): RegisteredChannel[] {
  const channels: RegisteredChannel[] = [];
  for (const [instanceId, instance] of Object.entries(config.channels.feishu.instances)) {
    if (!instance.enabled) continue;
    const appId = env[instance.appIdEnv]?.trim();
    const appSecret = env[instance.appSecretEnv]?.trim();
    if (!appId || !appSecret) {
      throw new Error(`飞书实例 ${instanceId} 已启用，但缺少 ${instance.appIdEnv} 或 ${instance.appSecretEnv}。`);
    }
    const domain = instance.domain ?? "feishu";
    channels.push({
      name: `feishu:${instanceId}`,
      signature: instanceSignature({
        instanceId,
        appId,
        appSecret,
        groupMode: instance.groupMode,
        replyInThread: instance.replyInThread,
        domain,
      }),
      adapter: new FeishuAdapter({
        instanceId,
        appId,
        appSecret,
        groupMode: instance.groupMode,
        replyInThread: instance.replyInThread,
        domain,
      }),
    });
  }
  return channels;
}
