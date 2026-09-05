import type { Command } from "commander";
import { PiService } from "@di/core";
import { createChannelRegistry } from "../channels/channel-registry.js";
import { loadServiceConfig, type ServiceConfigInput } from "../config/service-config.js";

interface DaemonOptions {
  dataDir?: string;
  config?: string;
  maxPendingOperationsPerUser?: number;
  feishuEnabled?: boolean;
  feishuGroupMode?: "disabled" | "mention" | "open";
  feishuReplyInThread?: boolean;
}

function integer(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new Error("必须是 1 到 100 的整数。");
  return parsed;
}

async function runDaemon(input: ServiceConfigInput): Promise<void> {
  const config = await loadServiceConfig(input);
  const service = new PiService({
    dataDir: config.dataDir,
    maxPendingOperationsPerUser: config.agent.maxPendingOperationsPerUser,
  });
  const channels = createChannelRegistry(config, {
    feishuAppId: process.env.FEISHU_APP_ID,
    feishuAppSecret: process.env.FEISHU_APP_SECRET,
  });

  if (channels.length === 0) {
    await service.shutdown();
    throw new Error("没有启用的远程渠道。");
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
  };
  process.once("SIGINT", () => void shutdown("SIGINT").then(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown("SIGTERM").then(() => process.exit(0)));
}

export function registerDaemonCommand(program: Command): void {
  program
    .command("daemon")
    .description("启动显式启用的远程渠道")
    .option("--data-dir <path>", "数据目录")
    .option("--config <path>", "service.json 路径")
    .option("--max-pending-operations-per-user <number>", "每用户执行中和等待操作上限", integer)
    .option("--feishu-enabled", "启用飞书渠道")
    .option("--feishu-disabled", "禁用飞书渠道")
    .option("--feishu-group-mode <mode>", "群聊模式 disabled|mention|open")
    .option("--feishu-reply-in-thread", "群聊回复进入话题")
    .option("--no-feishu-reply-in-thread", "群聊回复不主动进入话题")
    .action(async (options: DaemonOptions & { feishuDisabled?: boolean }) => {
      const mode = options.feishuGroupMode;
      if (mode !== undefined && mode !== "disabled" && mode !== "mention" && mode !== "open") {
        throw new Error("--feishu-group-mode 必须是 disabled、mention 或 open。");
      }
      await runDaemon({
        dataDir: options.dataDir,
        configPath: options.config,
        maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
        feishuEnabled: options.feishuDisabled ? false : options.feishuEnabled,
        feishuGroupMode: mode,
        feishuReplyInThread: options.feishuReplyInThread,
      });
    })
    .addHelpText("after", `
配置优先级：
  代码默认值 → service.json → 环境变量 → 当前命令选项

示例：
  di daemon
  di daemon --feishu-enabled
  di daemon --config ./service.json
  di daemon --feishu-enabled --feishu-group-mode mention
`);
}
