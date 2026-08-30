/**
 * daemon 入口：装配核心服务与各渠道适配器。
 *
 * 环境变量：
 *   FEISHU_APP_ID / FEISHU_APP_SECRET   飞书应用凭证（启用飞书渠道）
 *   PI_SERVICE_DATA_DIR                 数据根目录（默认 ./data）
 */
import { PiService } from "@di/core";
import { FeishuAdapter } from "./channels/feishu/feishu-adapter.js";

async function main(): Promise<void> {
  const service = new PiService();

  const channels: Array<{ name: string; start: () => Promise<void> }> = [];

  const { FEISHU_APP_ID, FEISHU_APP_SECRET } = process.env;
  if (FEISHU_APP_ID && FEISHU_APP_SECRET) {
    const feishu = new FeishuAdapter({ appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET });
    channels.push({
      name: "feishu",
      start: () =>
        feishu.initialize((message) =>
          service.handleChannelMessage(
            message.platform,
            message.platformUserId,
            message.text,
            message.displayName,
          ),
        ),
    });
  } else {
    console.warn("[daemon] 未配置 FEISHU_APP_ID/FEISHU_APP_SECRET，跳过飞书渠道");
  }

  if (channels.length === 0) {
    console.error("[daemon] 没有可用渠道，退出");
    process.exit(1);
  }

  for (const channel of channels) {
    await channel.start();
    console.log(`[daemon] 渠道已启动: ${channel.name}`);
  }

  // 优雅退出
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] 收到 ${signal}，正在退出…`);
    await service.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main();
