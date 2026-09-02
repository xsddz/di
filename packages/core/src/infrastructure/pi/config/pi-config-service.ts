/**
 * PiConfigService：pi 全局共享 + 用户覆盖配置管理（docs/design/02-config.md）。
 *
 * - models.json 合并：全局为基础，用户覆盖同名 provider → 写入合并文件
 * - 认证：链式 CredentialStore（用户优先，全局兜底）
 * - ModelRuntime：统一创建，models-store.json 按用户隔离
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PiCredentialStore } from "./pi-credential-store.js";
import type { UserSpace } from "../../../domain/userspace/user-space.js";

interface ModelsConfig {
  providers?: Record<string, unknown>;
  /** 可选：全局默认模型，格式 "provider/modelId"；未设置时取可用列表第一个 */
  defaultModel?: string;
  [key: string]: unknown;
}

async function readJson(path: string): Promise<ModelsConfig> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as ModelsConfig;
  } catch {
    return {};
  }
}

export class PiConfigService {
  constructor(private readonly userSpace: UserSpace) {}

  /** 用户优先、全局兜底的 pi CredentialStore；写入始终落到用户 auth.json。 */
  createCredentialStore(userId: string): PiCredentialStore {
    return new PiCredentialStore(
      this.userSpace.userAuthPath(userId),
      this.userSpace.globalAuthPath(),
    );
  }

  /**
   * 合并全局 + 用户 models.json，返回应传给 ModelRuntime 的 modelsPath。
   * - 两者都无 → null（仅内置模型）
   * - 仅全局 → 全局路径（无需合并文件）
   * - 有用户配置 → 写入用户目录下 models.merged.json 后返回
   */
  async resolveModelsPath(userId: string): Promise<string | null> {
    const globalPath = this.userSpace.globalModelsPath();
    const userPath = this.userSpace.userModelsPath(userId);

    const [globalConfig, userConfig] = await Promise.all([
      readJson(globalPath),
      readJson(userPath),
    ]);
    const hasUserProviders = userConfig.providers && Object.keys(userConfig.providers).length > 0;

    if (!hasUserProviders) {
      return globalConfig.providers && Object.keys(globalConfig.providers).length > 0
        ? globalPath
        : null;
    }

    const merged: ModelsConfig = {
      ...globalConfig,
      providers: {
        ...(globalConfig.providers ?? {}),
        ...(userConfig.providers ?? {}), // 用户覆盖同名 provider
      },
    };

    const mergedPath = this.userSpace.mergedModelsPath(userId);
    await mkdir(dirname(mergedPath), { recursive: true });
    const tmp = `${mergedPath}.tmp`;
    await writeFile(tmp, JSON.stringify(merged, null, 2), "utf-8");
    await rename(tmp, mergedPath);
    return mergedPath;
  }

  /** 为用户创建 ModelRuntime（认证 + 模型配置 + 目录缓存均按用户隔离） */
  async createModelRuntime(userId: string): Promise<ModelRuntime> {
    const modelsPath = await this.resolveModelsPath(userId);
    return ModelRuntime.create({
      credentials: this.createCredentialStore(userId),
      modelsPath,
      modelsStorePath: `${this.userSpace.agentDir(userId)}/models-store.json`,
      refreshOnCreate: false,
    });
  }

  /** 全局配置指定的默认模型（"provider/modelId"），未配置返回 null */
  async getGlobalDefaultModel(): Promise<{ provider: string; id: string } | null> {
    const config = await readJson(this.userSpace.globalModelsPath());
    if (!config.defaultModel) return null;
    const slash = config.defaultModel.indexOf("/");
    if (slash <= 0) {
      console.warn(`[config] defaultModel 格式错误（应为 provider/modelId）: ${config.defaultModel}`);
      return null;
    }
    return { provider: config.defaultModel.slice(0, slash), id: config.defaultModel.slice(slash + 1) };
  }

  /** 管理员/展示用：列出全局模型池（provider 与模型名） */
  async listGlobalModels(): Promise<Array<{ provider: string; models: string[] }>> {
    const config = await readJson(this.userSpace.globalModelsPath());
    return Object.entries(config.providers ?? {}).map(([name, value]) => {
      const models = ((value as { models?: Array<{ id?: string }> }).models ?? [])
        .map((m) => m.id ?? "")
        .filter(Boolean);
      return { provider: name, models };
    });
  }
}
