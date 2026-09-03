/** daemon 入口：加载服务配置，通过渠道注册表装配所有远程 Adapter。 */
import { PiService } from "@di/core";
import { createChannelRegistry } from "./channels/channel-registry.js";
import { loadServiceConfig, parseDaemonArgs } from "./config/service-config.js";

async function main(): Promise<void> {
  const flags = parseDaemonArgs(process.argv.slice(2));
  const config = await loadServiceConfig(flags);
  const service = new PiService({
    dataDir: config.dataDir,
    maxPendingOperationsPerUser: config.agent.maxPendingOperationsPerUser,
  });
  const channels = createChannelRegistry(config, {
    feishuAppId: process.env.FEISHU_APP_ID,
    feishuAppSecret: process.env.FEISHU_APP_SECRET,
  });

  if (channels.length === 0) {
    console.error("[daemon] 没有启用的远程渠道，退出");
    await service.shutdown();
    process.exitCode = 1;
    return;
  }

  for (const channel of channels) {
    await channel.adapter.initialize((message, context) => service.handleChannelMessage(message, context));
    console.log(`[daemon] 渠道已启动: ${channel.name}`);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] 收到 ${signal}，正在退出…`);
    await Promise.allSettled(channels.map((channel) => channel.adapter.shutdown()));
    await service.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main().catch((error) => {
  console.error("[daemon] 启动失败:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
