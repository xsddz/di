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
  const seenAppIds = new Map<string, string>();
  for (const [instanceId, instance] of Object.entries(config.channels.feishu.instances)) {
    if (!instance.enabled) continue;
    const appId = env[instance.appIdEnv]?.trim();
    const appSecret = env[instance.appSecretEnv]?.trim();
    if (!appId || !appSecret) {
      throw new Error(`飞书实例 ${instanceId} 已启用，但缺少 ${instance.appIdEnv} 或 ${instance.appSecretEnv}。`);
    }
    const domain = instance.domain ?? "feishu";
    const appKey = `${domain}:${appId}`;
    const existingInstance = seenAppIds.get(appKey);
    if (existingInstance) {
      throw new Error(
        `飞书 App ID (${appId}) 同时被多个已启用实例绑定：${existingInstance}、${instanceId}。同一飞书应用只能启用一个实例（否则长连接会互相抢占事件）；请先停用或移除多余实例（例如 di channel feishu remove ${existingInstance}）。`,
      );
    }
    seenAppIds.set(appKey, instanceId);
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
