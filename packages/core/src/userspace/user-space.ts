/**
 * UserSpace：用户家目录生命周期管理。
 *
 * 家目录即用户的世界范围（docs/00-overview.md §3.2）：
 * - /{dataDir}/homes/{userId}/.pi/agent/   pi 配置、会话、认证
 * - /{dataDir}/homes/{userId}/workspace/   对话中文件操作的默认 cwd
 */
import { mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const AGENT_SUBDIRS = ["sessions", "skills", "extensions", "prompts", "themes"];

export class UserSpace {
  constructor(private readonly dataDir: string) {}

  home(userId: string): string {
    return resolve(this.dataDir, "homes", userId);
  }

  agentDir(userId: string): string {
    return resolve(this.home(userId), ".pi", "agent");
  }

  workspace(userId: string): string {
    return resolve(this.home(userId), "workspace");
  }

  inbox(userId: string): string {
    return resolve(this.workspace(userId), "inbox");
  }

  sessionsDir(userId: string): string {
    return resolve(this.agentDir(userId), "sessions");
  }

  userModelsPath(userId: string): string {
    return resolve(this.agentDir(userId), "models.json");
  }

  mergedModelsPath(userId: string): string {
    return resolve(this.agentDir(userId), "models.merged.json");
  }

  userAuthPath(userId: string): string {
    return resolve(this.agentDir(userId), "auth.json");
  }

  globalDir(): string {
    return resolve(this.dataDir, "config");
  }

  globalModelsPath(): string {
    return resolve(this.globalDir(), "models.json");
  }

  globalAuthPath(): string {
    return resolve(this.globalDir(), "auth.json");
  }

  /** 首次使用时创建家目录骨架 */
  async ensureHome(userId: string): Promise<void> {
    const agentDir = this.agentDir(userId);
    await mkdir(agentDir, { recursive: true });
    await Promise.all(AGENT_SUBDIRS.map((d) => mkdir(resolve(agentDir, d), { recursive: true })));
    await mkdir(this.workspace(userId), { recursive: true });
    await mkdir(this.inbox(userId), { recursive: true });
  }

  /**
   * 路径安全校验：解析后的绝对路径必须位于该用户家目录内。
   * 这是「家目录即世界」的强制边界（read/edit/write 工具层）。
   */
  isInsideHome(userId: string, target: string): boolean {
    const home = this.home(userId);
    const abs = isAbsolute(target) ? resolve(target) : resolve(home, target);
    return abs === home || abs.startsWith(home + "/");
  }
}
