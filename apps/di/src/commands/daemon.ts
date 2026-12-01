import type { Command } from "commander";
import { PiService } from "@di/core";
import { createChannelRegistry, type RegisteredChannel } from "../channels/channel-registry.js";
import { applyEnvFileToProcess } from "../config/env-file.js";
import { loadServiceConfig, resolveServicePaths, type ServiceConfigInput } from "../config/service-config.js";

interface DaemonOptions {
  dataDir?: string;
  config?: string;
  envFile?: string;
  maxPendingOperationsPerUser?: number;
}

function integer(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new Error("必须是 1 到 100 的整数。");
  return parsed;
}

async function runDaemon(input: ServiceConfigInput & { envFile?: string }): Promise<void> {
  if (input.envFile) {
    const loaded = await applyEnvFileToProcess(input.envFile);
    console.log(`[daemon] 已加载环境文件: ${loaded.path}（${loaded.loadedKeys.length} 项）`);
  }

  const { configPath } = resolveServicePaths(input, process.env);
  const config = await loadServiceConfig(input);
  const service = new PiService({
    dataDir: config.dataDir,
    maxPendingOperationsPerUser: config.agent.maxPendingOperationsPerUser,
  });

  console.log(`[daemon] 数据目录: ${config.dataDir}`);
  console.log(`[daemon] 配置文件: ${configPath}`);
  try {
    const modelStatus = await service.admin.getModelStatus();
    if (modelStatus.configError) {
      console.warn(`[daemon] 警告: 全局模型配置异常 — ${modelStatus.configError}`);
    } else if (modelStatus.availableModelsCount === 0) {
      console.warn("[daemon] 警告: 尚未配置可用的全局模型或凭据；用户需通过 /provider 自行配置，或由管理员执行 di admin 配置全局模型。");
    } else {
      const defaultInfo = modelStatus.defaultModel
        ? `，默认 ${modelStatus.defaultModel}${modelStatus.defaultModelValid && modelStatus.defaultModelAuthenticated ? "" : "（需检查）"}`
        : "";
      console.log(`[daemon] 全局模型就绪: ${modelStatus.availableModelsCount} 个可用模型${defaultInfo}`);
    }
  } catch (error) {
    console.warn(`[daemon] 警告: 无法检查全局模型状态: ${error instanceof Error ? error.message : String(error)}`);
  }

  let channels: RegisteredChannel[];
  try {
    channels = createChannelRegistry(config, process.env);
  } catch (error) {
    await service.shutdown();
    throw error;
  }

  if (channels.length === 0) {
    await service.shutdown();
    throw new Error(`没有启用的远程渠道。请先运行 di init --data-dir ${config.dataDir} 或在 ${configPath} 中启用飞书实例。`);
  }

  const startedChannels: RegisteredChannel[] = [];
  try {
    for (const channel of channels) {
      await channel.adapter.initialize((message, context) => service.handleChannelMessage(message, context));
      startedChannels.push(channel);
      console.log(`[daemon] 渠道已启动: ${channel.name}`);
    }
  } catch (error) {
    await Promise.allSettled(startedChannels.map((channel) => channel.adapter.shutdown()));
    await service.shutdown();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] 收到 ${signal}，正在退出…`);
    await Promise.allSettled(startedChannels.map((channel) => channel.adapter.shutdown()));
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
    .option("--env-file <path>", "启动前加载的环境变量文件")
    .option("--max-pending-operations-per-user <number>", "每用户执行中和等待操作上限", integer)
    .action(async function (this: Command, options: DaemonOptions) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      await runDaemon({
        dataDir: options.dataDir ?? globals.dataDir,
        configPath: options.config,
        envFile: options.envFile,
        maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
      });
    });
}
