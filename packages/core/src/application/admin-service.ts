/** AdminService：所有管理入口共享的唯一用例实现。 */
import type {
  GlobalCredentialSummary,
  GlobalCustomProviderInput,
  GlobalModelCatalog,
  GlobalModelDefinitionInput,
  GlobalModelStatus,
  GlobalProviderSummary,
  SetGlobalApiKeyResult,
} from "../ports/administration/model-catalog.js";
import type { RuntimeAdministration } from "../ports/administration/runtime-administration.js";
import type { IdentityService } from "../domain/identity/identity-service.js";
import type { ProviderProtocol } from "../ports/provider/provider-management.js";

const PROTOCOL_ALIASES: Record<string, ProviderProtocol> = {
  "openai-chat": "openai-completions",
  "openai-completions": "openai-completions",
  "openai-responses": "openai-responses",
  anthropic: "anthropic-messages",
  "anthropic-messages": "anthropic-messages",
  gemini: "google-generative-ai",
  google: "google-generative-ai",
  "google-generative-ai": "google-generative-ai",
};

function parseProtocol(value: string): ProviderProtocol {
  const protocol = PROTOCOL_ALIASES[value.trim().toLowerCase()];
  if (!protocol) {
    throw new Error(`不支持的协议类型: ${value}。支持: openai-completions, openai-responses, anthropic-messages, google-generative-ai`);
  }
  return protocol;
}

function parseChannelFilter(spec?: string): { platform?: string; channelInstanceId?: string } | undefined {
  if (!spec) return undefined;
  const trimmed = spec.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0 || colon === trimmed.length - 1) {
    throw new Error(`渠道实例格式无效: ${spec}（应为 <platform>:<instanceId>，例如 feishu:default）`);
  }
  return {
    platform: trimmed.slice(0, colon),
    channelInstanceId: trimmed.slice(colon + 1),
  };
}

export class AdminService {
  constructor(
    private readonly identity: IdentityService,
    private readonly config: GlobalModelCatalog,
    private readonly runtimes?: RuntimeAdministration,
  ) {}

  async execute(args: string): Promise<string> {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    return this.executeTokens(parts);
  }

  /**
   * 以已分词参数列表执行管理命令，避免命令行参数中的空格被二次拆分。
   * 当 `throwOnUsage` 为 true 时，参数不匹配会抛错（便于 CLI 返回非零退出码）。
   */
  async executeTokens(rawParts: readonly string[], options?: { throwOnUsage?: boolean }): Promise<string> {
    const parts = rawParts.map((part) => part.trim()).filter((part) => part.length > 0);
    const [group, action, ...rest] = parts;
    const usageOrThrow = (message: string): string => {
      if (options?.throwOnUsage) {
        throw new Error(message);
      }
      return message;
    };
    if (!group) return usageOrThrow(this.usage());
    if (group === "model") {
      if (action === "list" && rest.length === 0) return this.modelList();
      if (action === "default") return this.modelDefault(rest, options?.throwOnUsage);
      return usageOrThrow("用法: model list | model default [provider/modelId | --clear]");
    }
    if (group === "provider") {
      if (!action || (action === "list" && rest.every((token) => token === "--all"))) {
        return this.providerList(rest.includes("--all"));
      }
      if (action === "override" && rest.length === 2) return this.providerOverrideText(rest[0]!, rest[1]!);
      if (action === "remove" && rest.length === 1) return this.providerRemoveText(rest[0]!);
      if (action === "add-model" && rest.length === 2) return this.providerAddModelText(rest[0]!, rest[1]!);
      if (action === "remove-model" && rest.length === 2) return this.providerRemoveModelText(rest[0]!, rest[1]!);
      return usageOrThrow("用法: provider list [--all] | provider override <id> <baseUrl> | provider remove <id> | provider add-model|remove-model <providerId> <modelId>");
    }
    if (group === "auth") {
      if ((!action || action === "list") && rest.length === 0) return this.authList();
      if (action === "remove" && rest.length === 1) return this.authRemoveText(rest[0]!);
      return usageOrThrow("用法: auth list | auth remove <providerId>（设置全局 API Key 请在受信任本地终端执行 di admin auth set <providerId>）");
    }
    if (group === "user") {
      if (action === "list" && rest.length === 0) return this.userList();
      if (action === "merge" && rest.length === 2) return this.userMerge(rest[0]!, rest[1]!);
      if (action === "rename" && (rest.length === 2 || rest.length === 3)) {
        return this.userRename(rest[0]!, rest[1]!, rest[2]);
      }
      if (action === "unbind" && (rest.length === 1 || rest.length === 2)) {
        return this.userUnbind(rest[0]!, rest[1]);
      }
      if ((action === "enable" || action === "disable") && rest.length === 1) return this.userStatus(rest[0]!, action === "enable" ? "active" : "disabled");
      return usageOrThrow("用法: user list | user merge <from> <to> | user rename <userId> <newName> [platform:instance] | user unbind <userId> [platform:instance] | user enable|disable <userId>");
    }
    if (group === "grant" || group === "revoke") {
      if (action && rest.length === 0) return this.setAdmin(action, group === "grant");
      return usageOrThrow("用法: grant|revoke <userId>");
    }
    if (group === "admin") {
      if ((action === "grant" || action === "revoke") && rest.length === 1) return this.setAdmin(rest[0]!, action === "grant");
      return usageOrThrow("用法: grant|revoke <userId>");
    }
    if (group === "runtime") {
      if (action === "list" && rest.length === 0) return this.runtimeList();
      if (action === "abort" && rest.length === 1) return this.runtimeAbort(rest[0]!);
      if (action === "invalidate" && rest.length === 1) return this.runtimeInvalidate(rest[0]!);
      return usageOrThrow("用法: runtime list | runtime abort|invalidate <userId>");
    }
    return usageOrThrow(this.usage());
  }

  private usage(): string {
    return [
      "可用管理命令：",
      "  model list",
      "  model default [provider/modelId | --clear]",
      "  provider list [--all]",
      "  provider override <providerId> <baseUrl>",
      "  provider remove <providerId>",
      "  provider add-model|remove-model <providerId> <modelId>",
      "  auth list | auth remove <providerId>",
      "  user list",
      "  user merge <from> <to>",
      "  user rename <userId> <newName> [platform:instance]",
      "  user unbind <userId> [platform:instance]",
      "  user enable|disable <userId>",
      "  grant|revoke <userId>",
      "  runtime list",
      "  runtime abort|invalidate <userId>",
    ].join("\n");
  }

  async getModelStatus(): Promise<GlobalModelStatus> {
    if (!this.config.getGlobalModelStatus) {
      throw new Error("当前配置后端不支持全局模型状态查询。");
    }
    return this.config.getGlobalModelStatus();
  }

  async setDefaultModel(modelRef: string | null): Promise<{ defaultModel?: string; authenticated: boolean }> {
    if (!this.config.setGlobalDefaultModel) {
      throw new Error("当前配置后端不支持修改全局默认模型。");
    }
    return this.config.setGlobalDefaultModel(modelRef);
  }

  async setCustomProvider(input: Omit<GlobalCustomProviderInput, "protocol"> & { protocol: string }): Promise<GlobalProviderSummary> {
    if (!this.config.setGlobalCustomProvider) {
      throw new Error("当前配置后端不支持配置全局自定义供应商。");
    }
    return this.config.setGlobalCustomProvider({
      ...input,
      protocol: parseProtocol(input.protocol),
    });
  }

  async setBuiltInOverride(providerId: string, baseUrl: string): Promise<GlobalProviderSummary> {
    if (!this.config.setGlobalBuiltInOverride) {
      throw new Error("当前配置后端不支持覆盖内置供应商。");
    }
    return this.config.setGlobalBuiltInOverride(providerId, baseUrl);
  }

  async removeProvider(providerId: string): Promise<{ removed: boolean; referencedByDefault: boolean }> {
    if (!this.config.removeGlobalProvider) {
      throw new Error("当前配置后端不支持删除全局供应商。");
    }
    return this.config.removeGlobalProvider(providerId);
  }

  async addProviderModel(providerId: string, model: GlobalModelDefinitionInput): Promise<GlobalProviderSummary> {
    if (!this.config.addGlobalProviderModel) {
      throw new Error("当前配置后端不支持添加全局模型。");
    }
    return this.config.addGlobalProviderModel(providerId, model);
  }

  async removeProviderModel(providerId: string, modelId: string): Promise<GlobalProviderSummary> {
    if (!this.config.removeGlobalProviderModel) {
      throw new Error("当前配置后端不支持移除全局模型。");
    }
    return this.config.removeGlobalProviderModel(providerId, modelId);
  }

  async discoverProviderModels(input: {
    baseUrl: string;
    protocol: string;
    providerId?: string;
    allowPrivate?: boolean;
  }): Promise<Array<{ id: string; name?: string }>> {
    if (!this.config.discoverModels) {
      throw new Error("当前配置后端不支持模型自动发现。");
    }
    return this.config.discoverModels({
      ...input,
      protocol: parseProtocol(input.protocol),
    });
  }

  async listCredentials(): Promise<GlobalCredentialSummary[]> {
    if (!this.config.listGlobalCredentials) {
      throw new Error("当前配置后端不支持查询全局凭据。");
    }
    return this.config.listGlobalCredentials();
  }

  async setApiKey(providerId: string, apiKey: string): Promise<SetGlobalApiKeyResult> {
    if (!this.config.setGlobalApiKey) {
      throw new Error("当前配置后端不支持写入全局凭据。");
    }
    return this.config.setGlobalApiKey(providerId, apiKey);
  }

  async removeCredential(providerId: string): Promise<boolean> {
    if (!this.config.removeGlobalCredential) {
      throw new Error("当前配置后端不支持删除全局凭据。");
    }
    return this.config.removeGlobalCredential(providerId);
  }

  private async modelList(): Promise<string> {
    if (!this.config.getGlobalModelStatus) {
      const providers = await this.config.listGlobalModels();
      if (providers.length === 0) return "全局模型池为空（仅内置模型可用）。";
      return ["全局模型池：", ...providers.map((p) => `  ${p.provider}\n${p.models.map((m) => `    - ${m}`).join("\n") || "    (无模型)"}`)].join("\n");
    }
    const status = await this.config.getGlobalModelStatus();
    if (status.configError) {
      return `全局模型配置异常：${status.configError}`;
    }
    const lines: string[] = [];
    if (status.defaultModel) {
      const badge = !status.defaultModelValid
        ? "[模型不存在]"
        : status.defaultModelAuthenticated
          ? "[已就绪]"
          : "[未配置凭据]";
      lines.push(`全局默认模型：${status.defaultModel} ${badge}`);
    } else {
      lines.push("全局默认模型：未设置（自动选用首个可用模型）");
    }

    if (status.customProviders.length > 0) {
      lines.push("", "全局自定义/覆盖供应商：");
      for (const provider of status.customProviders) {
        const tag = provider.builtInOverride ? "内置覆盖" : provider.protocol ?? "custom";
        const auth = provider.authConfigured ? "已认证" : "未认证";
        lines.push(`  ${provider.id} [${tag} · ${auth}]${provider.baseUrl ? `  ${provider.baseUrl}` : ""}`);
        if (provider.builtInOverride) {
          lines.push("    (沿用 pi 内置模型目录)");
        } else if (provider.models.length === 0) {
          lines.push("    (无模型)");
        } else {
          for (const model of provider.models) lines.push(`    - ${model}`);
        }
      }
    }

    if (status.availableProviders.length > 0) {
      lines.push("", `当前可用模型（已具备凭据，共 ${status.availableModelsCount} 个）：`);
      for (const provider of status.availableProviders) {
        lines.push(`  - ${provider.id}（${provider.name}，${provider.modelCount} 个模型）`);
      }
    } else {
      lines.push("", "当前暂无可用模型：请配置全局 API Key（di admin auth set <provider>）或设置供应商环境变量。");
    }
    return lines.join("\n");
  }

  private async modelDefault(rest: string[], throwOnUsage = false): Promise<string> {
    if (rest.length === 0) {
      const status = await this.getModelStatus();
      if (!status.defaultModel) return "当前未设置全局默认模型（将自动选用首个可用模型）。";
      const note = !status.defaultModelValid
        ? " [警告：模型不存在]"
        : status.defaultModelAuthenticated
          ? " [已就绪]"
          : " [提示：尚未配置凭据]";
      return `当前全局默认模型：${status.defaultModel}${note}`;
    }
    if (rest.length === 1 && rest[0] === "--clear") {
      await this.setDefaultModel(null);
      return "已清除全局默认模型（将自动选用首个可用模型）。";
    }
    if (rest.length !== 1) {
      const message = "用法: model default [provider/modelId | --clear]";
      if (throwOnUsage) throw new Error(message);
      return message;
    }
    const result = await this.setDefaultModel(rest[0]!);
    return result.authenticated
      ? `全局默认模型已设置为：${result.defaultModel}（凭据已就绪）。`
      : `全局默认模型已设置为：${result.defaultModel}。\n提示：该供应商尚未配置全局凭据，请执行 di admin auth set ${result.defaultModel!.split("/")[0]} 或配置对应环境变量。`;
  }

  private async providerList(showAll: boolean): Promise<string> {
    if (!this.config.listKnownProviders) {
      return this.modelList();
    }
    const providers = await this.config.listKnownProviders();
    const visible = showAll
      ? providers
      : providers.filter((item) => item.custom || item.builtInOverride || item.authConfigured);
    if (visible.length === 0) {
      return "当前尚未配置任何全局自定义供应商或已认证内置供应商。\n提示：运行 provider list --all 查看全部内置供应商 ID。";
    }
    return [
      showAll ? `全部供应商（共 ${visible.length} 个）：` : `已配置/已认证供应商（共 ${visible.length} 个，运行 provider list --all 查看全部内置供应商）：`,
      ...visible.map((item) => {
        const kind = item.custom ? "自定义" : item.builtInOverride ? "内置覆盖" : "内置";
        const auth = item.authConfigured ? "已认证" : "未认证";
        return `  ${item.id.padEnd(22)} ${item.name}  [${kind} · ${auth} · ${item.modelCount} 个模型]`;
      }),
    ].join("\n");
  }

  private async providerOverrideText(providerId: string, baseUrl: string): Promise<string> {
    const saved = await this.setBuiltInOverride(providerId, baseUrl);
    return [
      `已更新内置供应商覆盖：${saved.id}`,
      `Base URL：${saved.baseUrl}`,
      saved.authConfigured
        ? "认证状态：已配置"
        : `认证状态：未配置（请执行 di admin auth set ${saved.id} 或设置对应环境变量）`,
    ].join("\n");
  }

  private async providerRemoveText(providerId: string): Promise<string> {
    const result = await this.removeProvider(providerId);
    if (!result.removed) return `全局 models.json 中不存在供应商：${providerId}`;
    return result.referencedByDefault
      ? `已删除全局供应商：${providerId}。\n提示：全局默认模型仍指向该供应商，请重新执行 model default 更新或清除。`
      : `已删除全局供应商：${providerId}。`;
  }

  private async providerAddModelText(providerId: string, modelId: string): Promise<string> {
    const saved = await this.addProviderModel(providerId, { id: modelId });
    return `已为全局供应商 ${saved.id} 保存模型 ${modelId}（当前共 ${saved.models.length} 个模型）。`;
  }

  private async providerRemoveModelText(providerId: string, modelId: string): Promise<string> {
    const saved = await this.removeProviderModel(providerId, modelId);
    return `已从全局供应商 ${saved.id} 移除模型 ${modelId}（剩余 ${saved.models.length} 个模型）。`;
  }

  private async authList(): Promise<string> {
    const credentials = await this.listCredentials();
    if (credentials.length === 0) {
      return "全局 auth.json 中暂未保存任何凭据（环境变量中的凭据仍可自动生效）。";
    }
    return [
      `全局已保存凭据（共 ${credentials.length} 个）：`,
      ...credentials.map((item) => `  - ${item.providerId} (${item.type})`),
    ].join("\n");
  }

  private async authRemoveText(providerId: string): Promise<string> {
    const removed = await this.removeCredential(providerId);
    return removed
      ? `已删除全局凭据：${providerId}（环境变量或用户个人凭据不受影响）。`
      : `全局 auth.json 中不存在凭据：${providerId}`;
  }

  private async userList(): Promise<string> {
    const users = await this.identity.listUsers();
    if (users.length === 0) return "暂无用户。";
    const identities = typeof this.identity.listIdentities === "function"
      ? await this.identity.listIdentities()
      : [];
    const byUser = new Map<string, string[]>();
    for (const item of identities) {
      const tag = `${item.platform}:${item.channelInstanceId}${item.accountName ? `(${item.accountName})` : ""}`;
      const list = byUser.get(item.userId) ?? [];
      list.push(tag);
      byUser.set(item.userId, list);
    }
    return [
      `共 ${users.length} 个用户：`,
      ...users.map((u) => {
        const bindings = byUser.get(u.userId);
        const bindingSuffix = bindings?.length ? `  [${bindings.join(", ")}]` : "";
        const osSuffix = u.osUser ? `  [linux:${u.osUser.username}]` : "";
        return `  ${u.userId}  ${u.displayName}${u.isAdmin ? " [管理员]" : ""}${u.status === "disabled" ? " [已禁用]" : ""}${osSuffix}${bindingSuffix}  ${new Date(u.createdAt).toISOString().slice(0, 10)}`;
      }),
    ].join("\n");
  }

  /** 原子中止并销毁指定用户的活动 runtime/Worker（确保 abort 异常也不跳过 invalidate）。 */
  async terminateUserRuntime(userId: string): Promise<void> {
    try {
      await this.runtimes?.abortUser(userId);
    } finally {
      await this.runtimes?.invalidateUser(userId);
    }
  }

  private async userMerge(from: string, to: string): Promise<string> {
    await this.identity.mergeUsers(from, to);
    await this.terminateUserRuntime(from);
    return `已将 ${from} 的身份绑定合并到 ${to}（家目录跟随 ${to}）。`;
  }

  private async userRename(userId: string, accountName: string, channelSpec?: string): Promise<string> {
    const result = await this.identity.renameAccount(userId, accountName, parseChannelFilter(channelSpec));
    const scopes = result.updatedIdentities.map((item) => `${item.platform}:${item.channelInstanceId}`).join(", ");
    return `已将 ${userId} 在 ${scopes} 的账号名称修改为 ${result.accountName}（家目录与会话保持不变）。`;
  }

  private async userUnbind(userId: string, channelSpec?: string): Promise<string> {
    const result = await this.identity.unbindIdentities(userId, parseChannelFilter(channelSpec));
    await this.terminateUserRuntime(userId);
    const scopes = result.removedIdentities.map((item) => `${item.platform}:${item.channelInstanceId}`).join(", ");
    return `已解绑 ${userId} 的渠道身份（${scopes}）。原家目录保留在磁盘上；该渠道用户下次发送消息时可重新执行 /init 初始化新账号。`;
  }

  private async userStatus(userId: string, status: "active" | "disabled"): Promise<string> {
    await this.identity.setStatus(userId, status);
    if (status === "disabled") {
      await this.terminateUserRuntime(userId);
    }
    return status === "active" ? `已启用用户 ${userId}。` : `已禁用用户 ${userId}，并终止其活动 runtime。`;
  }

  private async setAdmin(userId: string, isAdmin: boolean): Promise<string> {
    await this.identity.setAdmin(userId, isAdmin);
    return isAdmin ? `已授予 ${userId} 管理员权限。` : `已撤销 ${userId} 管理员权限。`;
  }

  private requireRuntimes(): RuntimeAdministration {
    if (!this.runtimes) throw new Error("当前 Agent Backend 不支持 runtime 管理。");
    return this.runtimes;
  }

  private async runtimeList(): Promise<string> {
    const items = await this.requireRuntimes().listActiveRuntimes();
    if (items.length === 0) return "当前没有活动用户 runtime。";
    return ["活动 runtime：", ...items.map((item) => `  ${item.userId}${item.conversationScope ? `  ${item.conversationScope.kind}:${item.conversationScope.key}` : ""}  ${item.activeOperation ?? "idle"}${item.queued ? ` [queued:${item.queuedRequests}]` : ""}${item.cached ? " [cached]" : ""}`)].join("\n");
  }

  private async runtimeAbort(userId: string): Promise<string> {
    const result = await this.requireRuntimes().abortUser(userId);
    return `用户 ${userId}：${result.aborted ? "已中止活动操作" : "无活动操作"}，${result.clearedQueuedRequests ? "已取消等待请求" : "无等待请求"}。`;
  }

  private async runtimeInvalidate(userId: string): Promise<string> {
    const invalidated = await this.requireRuntimes().invalidateUser(userId);
    return invalidated ? `已使 ${userId} 的 runtime 失效。` : `${userId} 当前没有 runtime 缓存。`;
  }
}
