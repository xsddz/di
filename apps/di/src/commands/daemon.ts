import type { Command } from "commander";
import { PiService } from "@di/core";
import { createChannelRegistry } from "../channels/channel-registry.js";
import { loadServiceConfig, type ServiceConfigInput } from "../config/service-config.js";

interface DaemonOptions {
  dataDir?: string;
  config?: string;
  maxPendingOperationsPerUser?: number;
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
  const channels = createChannelRegistry(config, process.env);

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
    .action(async (options: DaemonOptions) => {
      await runDaemon({
        dataDir: options.dataDir,
        configPath: options.config,
        maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
      });
    });
}
