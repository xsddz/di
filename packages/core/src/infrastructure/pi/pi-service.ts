import { resolve } from "node:path";
import { CoreService, type CoreServiceOptions } from "../../application/service.js";
import { FileDeliveryService } from "../../domain/delivery/file-delivery-service.js";
import { IdentityService, type OsUserBinding } from "../../domain/identity/identity-service.js";
import { UserSpace } from "../../domain/userspace/user-space.js";
import type { AgentBackend } from "../../ports/agent/agent-backend.js";
import {
  DEFAULT_BROWSER_CONFIG,
  type BrowserConfig,
  type BrowserPort,
} from "../../ports/browser/browser.js";
import type { ChannelInstanceProfile } from "../../ports/platform/types.js";
import { CdpBrowserManager } from "../browser/cdp-browser-manager.js";
import { LinuxUserProvisioner, type LinuxIsolationSettings } from "../isolation/linux-user-provisioner.js";
import { PiAgentBackend } from "./agent/pi-agent-backend.js";
import { GlobalProviderProxy } from "./config/global-provider-proxy.js";
import { PiConfigService } from "./config/pi-config-service.js";
import { PiProviderManagement } from "./provider/pi-provider-service.js";
import {
  createLinuxSetprivSpawnResolver,
  OsUserAgentBackend,
  type WorkerSpawnResolver,
} from "./worker/os-user-agent-backend.js";

export interface PiServiceOsUserIsolationOptions {
  /** Linux 系统用户隔离配置；提供 customSpawnResolver 时可用于跨平台子进程测试。 */
  settings: LinuxIsolationSettings;
  /** 拉起 `di _worker` 所需的宿主可执行参数（例如 ["/usr/local/bin/di"] 或 [node, main.js]）。 */
  execArgs: string[];
  idleWorkerTimeoutMs?: number;
  provisioner?: LinuxUserProvisioner;
  customSpawnResolver?: WorkerSpawnResolver;
  onWorkerLog?: (userId: string, line: string) => void;
  onProvisioned?: (userId: string, binding: OsUserBinding) => void;
}

export interface PiServiceOptions {
  dataDir?: string;
  /** persistent 为默认持久会话；memory 使用 pi SessionManager.inMemory()。 */
  sessionMode?: "persistent" | "memory";
  maxPendingOperationsPerUser?: number;
  /** 测试或渐进迁移时可替换 Agent 实现；Provider/配置仍使用 pi infrastructure。 */
  backend?: AgentBackend;
  /** 可选：启用 Linux OS 用户隔离模式（每用户降权 Worker + 零密钥全局模型代理）。 */
  osUserIsolation?: PiServiceOsUserIsolationOptions;
  /** 可选：内置浏览器配置（默认关闭，支持本机无头 Chromium 或远程 CDP）。 */
  browser?: Partial<BrowserConfig>;
  /** 可选：自定义 BrowserPort 实现（测试或定制场景）。 */
  browserPort?: BrowserPort;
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

    const browserConfig: BrowserConfig = {
      ...DEFAULT_BROWSER_CONFIG,
      ...(options.browser ?? {}),
      viewport: {
        ...DEFAULT_BROWSER_CONFIG.viewport,
        ...(options.browser?.viewport ?? {}),
      },
    };

    let backend: AgentBackend;
    let provider;
    let runtimeAdministration;

    if (options.osUserIsolation && !options.backend) {
      const iso = options.osUserIsolation;
      const proxy = new GlobalProviderProxy(config);
      const provisioner = iso.provisioner ?? new LinuxUserProvisioner({ settings: iso.settings });
      const resolveWorkerSpawn =
        iso.customSpawnResolver ??
        createLinuxSetprivSpawnResolver({
          provisioner,
          identity,
          execArgs: iso.execArgs,
          shell: iso.settings.shell,
          onProvisioned: iso.onProvisioned,
        });
      const controlPlaneBrowser =
        options.browserPort ??
        (browserConfig.mode === "remote"
          ? new CdpBrowserManager({ userSpace, config: browserConfig })
          : undefined);
      const isolatedBackend = new OsUserAgentBackend({
        userSpace,
        configService: config,
        fileDelivery,
        proxy,
        resolveWorkerSpawn,
        sessionMode: options.sessionMode,
        maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
        idleWorkerTimeoutMs: iso.idleWorkerTimeoutMs,
        browserConfig,
        controlPlaneBrowser,
        onWorkerLog: iso.onWorkerLog,
      });
      userSpace.setHomeResolver((userId) => isolatedBackend.getKnownHomeDir(userId) ?? identity.getCachedOsHomeDir(userId));
      userSpace.setDriver(isolatedBackend);
      backend = isolatedBackend;
      provider = isolatedBackend.asProviderManagement();
      runtimeAdministration = isolatedBackend;
    } else {
      provider = new PiProviderManagement(userSpace, config);
      const browserPort =
        options.browserPort ??
        new CdpBrowserManager({ userSpace, config: browserConfig });
      backend = options.backend ?? new PiAgentBackend(userSpace, config, fileDelivery, {
        sessionMode: options.sessionMode,
        maxPendingOperationsPerUser: options.maxPendingOperationsPerUser,
        browser: browserPort,
        browserDefaultEnabled: browserConfig.enabled,
      });
      runtimeAdministration = backend instanceof PiAgentBackend ? backend : undefined;
    }

    const coreOptions: CoreServiceOptions = {
      userSpace,
      identity,
      fileDelivery,
      backend,
      provider,
      globalModels: config,
      runtimeAdministration,
      resolveInstanceProfile: options.resolveInstanceProfile,
    };
    super(coreOptions);
    this.config = config;
  }
}
