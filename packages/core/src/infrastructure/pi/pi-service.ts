import { resolve } from "node:path";
import { CoreService, type CoreServiceOptions } from "../../application/service.js";
import { FileDeliveryService } from "../../domain/delivery/file-delivery-service.js";
import { IdentityService } from "../../domain/identity/identity-service.js";
import { UserSpace } from "../../domain/userspace/user-space.js";
import type { AgentBackend } from "../../ports/agent/agent-backend.js";
import type { ChannelInstanceProfile } from "../../ports/platform/types.js";
import { PiAgentBackend } from "./agent/pi-agent-backend.js";
import { PiConfigService } from "./config/pi-config-service.js";
import { PiProviderManagement } from "./provider/pi-provider-service.js";

export interface PiServiceOptions {
  dataDir?: string;
  /** persistent 为默认持久会话；memory 使用 pi SessionManager.inMemory()。 */
  sessionMode?: "persistent" | "memory";
  maxPendingOperationsPerUser?: number;
  /** 测试或渐进迁移时可替换 Agent 实现；Provider/配置仍使用 pi infrastructure。 */
  backend?: AgentBackend;
  /** 可选：按接入平台与实例 ID 解析角色模板。 */
  resolveInstanceProfile?: (platform: string, channelInstanceId: string) => ChannelInstanceProfile | undefined;
}

/** pi 产品组合根；应用层 CoreService 本身不依赖 pi。 */
export class PiService extends CoreService {
  readonly config: PiConfigService;

  constructor(options: PiServiceOptions = {}) {
    const dataDir = resolve(options.dataDir ?? process.env.PI_SERVICE_DATA_DIR ?? "./data");
    const userSpace = new UserSpace(dataDir);
    const config = new PiConfigService(userSpace);
    const fileDelivery = new FileDeliveryService(userSpace);
    const identity = new IdentityService(resolve(dataDir, "users.json"));
    const provider = new PiProviderManagement(userSpace, config);
    const backend = options.backend ?? new PiAgentBackend(userSpace, config, fileDelivery, {
      sessionMode: options.sessionMode,
      maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
    });
    const coreOptions: CoreServiceOptions = {
      userSpace,
      identity,
      fileDelivery,
      backend,
      provider,
      globalModels: config,
      runtimeAdministration: backend instanceof PiAgentBackend ? backend : undefined,
      resolveInstanceProfile: options.resolveInstanceProfile,
    };
    super(coreOptions);
    this.config = config;
  }
}
