# Provider Management 协议

本文定义 DI 应用层管理供应商定义、模型目录覆盖和自动发现时使用的稳定 Port。它与 Agent 会话中的模型选择、认证凭据和当前 session 模型相互独立。

## 一、边界

`ProviderManagement` 负责：

- 列出当前用户的供应商配置；
- 新增自定义供应商；
- 覆盖实现内置供应商的 Base URL；
- 准备、确认、取消和原子提交配置草稿；
- 在安全网络边界内发现模型；
- 删除当前用户的供应商配置。

它不负责：

- 当前会话模型切换；
- OAuth/API Key 登录和 logout；
- 渠道 Secret Input；
- 供应商配置文件的具体格式；
- 将实现内部 API 枚举直接展示给用户。

## 二、代码真源

```text
packages/core/src/ports/provider/provider-management.ts
```

核心接口：

```ts
interface ProviderManagement {
  readonly id: string;
  readonly capabilities: ProviderManagementCapabilities;

  list(userId: string): Promise<ProviderInfo[]>;
  get(userId: string, providerId: string): Promise<ProviderInfo | undefined>;
  prepareAuto(...): Promise<ProviderDraft | ProviderProtocolChoice>;
  chooseProtocol(...): Promise<ProviderDraft>;
  commit(userId: string, token: string): Promise<ProviderInfo>;
  cancel(userId: string, token: string): Promise<boolean>;
  remove(userId: string, providerId: string): Promise<boolean>;
  reset(userId: string, providerId: string): Promise<boolean>;
}
```

## 三、稳定协议名

用户和应用层只使用以下 `protocol`：

```text
openai-completions
openai-responses
anthropic-messages
google-generative-ai
```

这些名称是 DI 协议值。具体实现负责映射到底层 Agent SDK 或配置文件字段。

## 四、能力声明

```ts
interface ProviderManagementCapabilities {
  list: boolean;
  customProviders: boolean;
  builtInOverrides: boolean;
  discovery: boolean;
}
```

`/provider` 的帮助展示和命令执行必须依据该 capability 与 Agent Backend 的认证 capability，不得根据实现 ID 写特例。

## 五、安全要求

- 配置保存必须使用确认草稿并支持超时、取消和用户绑定；
- 自动发现仅访问公网 HTTPS；
- 禁止重定向；
- DNS 解析到本机、内网或保留地址时必须拒绝；
- API Key 不得写入草稿、普通消息、交互 value 或日志；
- 保存后必须由实现权威解析器验证，失败时原子回滚；
- 用户删除只能删除用户层供应商覆盖；
- `reset` 只删除内置供应商的用户级覆盖并恢复内置定义，自定义供应商使用 `remove`；
- `headers`、`apiKey`、`samplingParams` 等支持 shell、环境插值或任意请求覆盖的实现字段不得由通用用户命令原样透传；`compat` 和 `modelOverrides` 只能通过稳定逐字段 allowlist schema 开放。

## 六、模块实现

- **pi 供应商管理实现**：[pi Agent Backend 实现](../implementations/pi-backend.md)（`packages/core/src/infrastructure/pi/provider/pi-provider-service.ts`）
- **Linux 多进程隔离代理**：[Linux `os-user` 隔离实现](../implementations/os-user-isolation.md)（`OsUserAgentBackend` 将用户侧 `ProviderManagement` 转发至降权 Worker）
