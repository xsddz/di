import type { PlatformMessageHandler } from "@di/core";
import type { ServiceConfig } from "../config/service-config.js";
import { createChannelRegistry, type RegisteredChannel } from "./channel-registry.js";

export interface ChannelReconcileResult {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: string[];
  failed: Array<{ name: string; error: string }>;
}

export type ChannelBuilder = (config: ServiceConfig, env: NodeJS.ProcessEnv) => RegisteredChannel[];

/**
 * 渠道生命周期管理器：支持首次启动与运行期 SIGHUP 增量对账。
 * - 配置未变化的实例保持连接与在线会话不中断；
 * - 新增实例按需建立连接；
 * - 停用或删除实例优雅关闭；
 * - 凭据或策略变更实例平滑重建。
 */
export class ChannelLifecycleManager {
  private readonly active = new Map<string, RegisteredChannel>();

  constructor(
    private readonly handler: PlatformMessageHandler,
    private readonly buildChannels: ChannelBuilder = createChannelRegistry,
  ) {}

  activeNames(): string[] {
    return [...this.active.keys()].sort();
  }

  /** 首次启动：任一渠道初始化失败时自动清理所有已启动渠道并抛错。 */
  async startInitial(config: ServiceConfig, env: NodeJS.ProcessEnv): Promise<RegisteredChannel[]> {
    const desired = this.buildChannels(config, env);
    if (desired.length === 0) return [];

    const started: RegisteredChannel[] = [];
    try {
      for (const channel of desired) {
        await channel.adapter.initialize(this.handler);
        started.push(channel);
        this.active.set(channel.name, channel);
      }
      return started;
    } catch (error) {
      for (const channel of started) this.active.delete(channel.name);
      await Promise.allSettled(started.map((channel) => channel.adapter.shutdown()));
      throw error;
    }
  }

  /**
   * 增量热重载对账：
   * 先完整构造目标列表（若配置或凭据缺失会在此处抛错，不触碰任何现有运行实例）。
   */
  async reconcile(config: ServiceConfig, env: NodeJS.ProcessEnv): Promise<ChannelReconcileResult> {
    const desiredList = this.buildChannels(config, env);
    const desired = new Map(desiredList.map((channel) => [channel.name, channel]));

    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];
    const unchanged: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];

    // 1. 停止已删除或已停用的实例
    for (const [name, current] of [...this.active.entries()]) {
      if (!desired.has(name)) {
        this.active.delete(name);
        await current.adapter.shutdown().catch(() => undefined);
        removed.push(name);
      }
    }

    // 2. 对比剩余实例：未变化保持不动，变更则重建，新增则启动
    for (const [name, next] of desired) {
      const current = this.active.get(name);
      if (current && current.signature === next.signature) {
        unchanged.push(name);
        continue;
      }

      if (current) {
        this.active.delete(name);
        await current.adapter.shutdown().catch(() => undefined);
      }

      try {
        await next.adapter.initialize(this.handler);
        this.active.set(name, next);
        if (current) updated.push(name);
        else added.push(name);
      } catch (error) {
        failed.push({
          name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { added, updated, removed, unchanged, failed };
  }

  async shutdownAll(): Promise<void> {
    const current = [...this.active.values()];
    this.active.clear();
    await Promise.allSettled(current.map((channel) => channel.adapter.shutdown()));
  }
}
