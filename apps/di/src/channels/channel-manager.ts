import type { PlatformMessageHandler } from "@di/core";
import type { ServiceConfig } from "../config/service-config.js";
import { createChannelSpecs, type ChannelDescriptor, type RegisteredChannel } from "./channel-registry.js";

export interface ChannelReconcileResult {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: string[];
  failed: Array<{ name: string; error: string }>;
}

export type ChannelBuilder = (config: ServiceConfig, env: NodeJS.ProcessEnv) => ChannelDescriptor[];

function materializeChannel(descriptor: ChannelDescriptor): RegisteredChannel {
  const adapter = descriptor.adapter ?? descriptor.createAdapter?.();
  if (!adapter) throw new Error(`渠道描述符 ${descriptor.name} 缺少适配器实例。`);
  return { name: descriptor.name, signature: descriptor.signature, adapter };
}

/**
 * 渠道生命周期管理器：支持首次启动与运行期 SIGHUP 增量对账。
 * - 配置未变化的实例不实例化新适配器，保持连接与在线会话不中断；
 * - 新增实例按需建立连接；
 * - 停用或删除实例优雅关闭；
 * - 凭据或策略变更实例平滑重建，初始化失败时回收失败实例内部资源。
 */
export class ChannelLifecycleManager {
  private readonly active = new Map<string, RegisteredChannel>();

  constructor(
    private readonly handler: PlatformMessageHandler,
    private readonly buildChannels: ChannelBuilder = createChannelSpecs,
  ) {}

  activeNames(): string[] {
    return [...this.active.keys()].sort();
  }

  /** 首次启动：任一渠道初始化失败时自动清理所有已启动渠道及失败实例并抛错。 */
  async startInitial(config: ServiceConfig, env: NodeJS.ProcessEnv): Promise<RegisteredChannel[]> {
    const desired = this.buildChannels(config, env);
    if (desired.length === 0) return [];

    const started: RegisteredChannel[] = [];
    let currentChannel: RegisteredChannel | undefined;
    try {
      for (const spec of desired) {
        currentChannel = materializeChannel(spec);
        await currentChannel.adapter.initialize(this.handler);
        started.push(currentChannel);
        this.active.set(currentChannel.name, currentChannel);
        currentChannel = undefined;
      }
      return started;
    } catch (error) {
      if (currentChannel) {
        await currentChannel.adapter.shutdown().catch(() => undefined);
      }
      for (const channel of started) this.active.delete(channel.name);
      await Promise.allSettled(started.map((channel) => channel.adapter.shutdown()));
      throw error;
    }
  }

  /**
   * 增量热重载对账：
   * 先完整校验目标配置与签名（若配置或凭据缺失会在此处抛错，不触碰任何现有运行实例）。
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

    // 2. 先统一停掉所有发生变更的旧实例（两阶段对账，避免多实例互换 App ID 时新旧连接短暂重叠）
    const toStart: Array<{ name: string; spec: (typeof desiredList)[number]; wasUpdate: boolean }> = [];
    for (const [name, spec] of desired) {
      const current = this.active.get(name);
      if (current && current.signature === spec.signature) {
        unchanged.push(name);
        continue;
      }
      if (current) {
        this.active.delete(name);
        await current.adapter.shutdown().catch(() => undefined);
      }
      toStart.push({ name, spec, wasUpdate: Boolean(current) });
    }

    // 3. 再统一初始化新增或重建的实例
    for (const { name, spec, wasUpdate } of toStart) {
      let next: RegisteredChannel | undefined;
      try {
        next = materializeChannel(spec);
        await next.adapter.initialize(this.handler);
        this.active.set(name, next);
        if (wasUpdate) updated.push(name);
        else added.push(name);
      } catch (error) {
        if (next) {
          await next.adapter.shutdown().catch(() => undefined);
        }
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
