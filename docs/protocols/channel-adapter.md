# 渠道适配协议（PlatformAdapter v1）

本文档定义核心服务与 CLI、飞书、Slack、Discord、桌面端等渠道之间的稳定边界。CLI 可以是进程内、按调用启动的内置 Adapter；远程渠道通常由 daemon 装载。实现一个渠道时，应以本文和 `packages/core/src/ports/platform/types.ts` 为准。具体 action、value schema、确认和重放规则见[结构化交互协议](./interaction.md)；认证秘密输入见[Secret Input 协议](./secret-input.md)；Conversation Scope 的运行机制和命令语义见[会话范围说明](../concepts/conversation-scope.md)。

## 一、目标

渠道协议需要同时满足：

1. **渠道自闭环**：渠道 SDK、连接、事件、媒体、卡片、回复关联、更新和回调全部留在渠道实现内；
2. **核心单一实现**：身份、权限、命令、模型、会话和业务规则只在 core 中实现；
3. **渠道无关交互**：核心只声明 `picker`、`confirmation` 等交互意图，渠道决定使用下拉、按钮、菜单或文本降级；
4. **能力真实声明**：Adapter 只声明当前已实现能力，不声明路线图能力；
5. **可降级**：缺少富交互能力的渠道使用 `fallbackText` 和编号输入完成同一功能。

---

## 二、职责边界

### 2.1 渠道必须自闭环的内容

| 类别 | 渠道职责 |
|------|----------|
| SDK 与认证 | 初始化平台 SDK、应用凭据、token 生命周期 |
| 连接 | WebSocket/Webhook/轮询、重连、连接日志 |
| 事件 | 注册平台事件、快速确认、事件去重、解析原始 payload |
| 身份提取 | 从平台事件提取平台用户 ID 和展示名 |
| 会话呈现 | reply/thread/channel/message 关联规则 |
| 富消息 | 卡片、Block Kit、Embed、Markdown 转换、长度限制 |
| 状态更新 | 占位消息、消息 patch、更新节流、失败降级 |
| 原生交互 | 下拉、按钮、表单和回调事件解析 |
| 媒体 | 平台文件 key、上传下载、大小限制（启用时） |
| 平台错误 | 权限、限流、格式错误分类和平台级重试 |

飞书相关代码只能位于：

```text
apps/di/src/channels/feishu/
```

`packages/core` 禁止依赖 `@larksuiteoapi/node-sdk` 或出现飞书 message_id、card schema 等类型。

### 2.2 核心职责

| 类别 | core 职责 |
|------|-----------|
| 身份 | `platform + channelInstanceId + platformUserId → internal userId`；首次账号初始化与应用内名称唯一性 |
| 用户空间 | 初始化后创建不可变 userId 对应的家目录和配置隔离 |
| 会话 | pi AgentSession 创建、缓存、持久化、消息串行 |
| 命令 | 命令解析、鉴权、执行、结果结构化 |
| 模型 | 可用模型、认证校验、动态切换、持久化默认模型 |
| 交互动作 | `model.select` 等稳定动作的业务执行 |
| 输出 | `OutgoingMessage`、`fallbackText`、`interaction`、可选模型状态 |

核心不得决定：飞书用卡片还是文本、Slack 用 Block Kit 还是附件、Discord 用 Embed 还是普通消息。

---

## 三、协议类型

代码真源：

```text
packages/core/src/ports/platform/types.ts
```

### 3.1 入站文本

```ts
interface ConversationScope {
  kind: "direct" | "group" | "thread";
  id: string;
}

interface IncomingTextMessage {
  type: "text";
  platform: string;
  channelInstanceId: string;
  platformUserId: string;
  displayName?: string;
  conversationScope?: ConversationScope;
  text: string;
}
```

渠道必须：

- 将平台原始消息转成纯文本；
- 移除平台专属的机器人 mention 占位符；
- 为每个已配置的渠道应用连接提供稳定且必填的 `channelInstanceId`；
- 使用该应用实例内稳定的平台用户 ID；
- 空消息在渠道层过滤或交给核心返回空消息提示。

### 3.2 入站附件

```ts
interface IncomingAttachmentMessage {
  type: "attachment";
  platform: string;
  channelInstanceId: string;
  platformUserId: string;
  displayName?: string;
  text?: string;
  attachments: IncomingAttachment[];
}

interface IncomingAttachment {
  type: "image" | "file";
  name: string;
  mimeType: string;
  size: number;
  data: string; // base64
}
```

v1 规则：

- 渠道使用平台 file_key/image_key 下载内容，不把平台 key 传入 core；
- core 不接受渠道提供的任意服务器路径；
- core 重新校验数量、大小、base64 长度、图片 MIME 和文件签名；
- core 规范化文件名并写入当前内部用户的 `workspace/inbox/`；
- 图片同时作为 pi 原生 image 输入；普通文件由模型按工作区安全路径使用工具读取；
- 当前限制为最多 5 个、单个 20 MiB、总计 30 MiB；
- 更大文件或流式文件传输需要未来协议版本，不应扩大 base64 v1 上限。

### 3.3 入站交互

```ts
interface IncomingInteraction {
  type: "interaction";
  platform: string;
  channelInstanceId: string;
  platformUserId: string;
  displayName?: string;
  action: string;
  value: string;
}
```

action 目录、value schema、副作用、幂等、token 生命周期和文本降级统一定义在[结构化交互协议](./interaction.md)。

**禁止做法**：渠道把交互拼成 slash-command 文本回灌核心。渠道必须上报结构化 action，由核心统一执行。

### 3.4 出站消息

```ts
interface OutgoingMessage {
  title?: string;
  text: string;
  fallbackText?: string;
  status?: MessageStatus;
  interaction?: MessageInteraction;
  attachments?: OutgoingAttachment[];
}

interface OutgoingAttachment {
  type: "image" | "file";
  name: string;
  mimeType: string;
  size: number;
  data: string; // base64，已由 core 完成权限和大小校验
}
```

字段语义：

| 字段 | 规则 |
|------|------|
| `title` | 可选；富渠道可作为正文标题，普通 AI 对话通常忽略 |
| `text` | 富渠道使用的简洁正文，也是最低降级内容 |
| `fallbackText` | 纯文本渠道的完整内容，例如完整编号模型列表 |
| `status` | 只用于模型运行、占位、模型异常等；纯命令通常不提供 |
| `interaction` | 渠道无关交互意图；渠道有能力则原生渲染，否则降级 |
| `attachments` | core 已安全读取的出站附件；渠道只能上传该内容，不读取服务器路径 |

### 3.5 Picker 与 Confirmation

```ts
interface PickerInteraction {
  type: "picker";
  action: string;
  placeholder: string;
  options: Array<{ label: string; value: string }>;
  selectedValue?: string;
}

interface ConfirmationInteraction {
  type: "confirmation";
  confirmAction: string;
  cancelAction: string;
  token: string;
  confirmLabel: string;
  cancelLabel: string;
  confirmTitle?: string;
  confirmText?: string;
}
```

渠道映射建议：

| 渠道 | Picker | Confirmation |
|------|--------|--------------|
| 飞书 | Card 2.0 `select_static` | Card 2.0 主按钮 + 取消按钮，回调走 `card.action.trigger` |
| Slack | Block Kit `static_select` | Block Kit actions 按钮 |
| Discord | String Select Menu | Buttons |
| CLI | 打印 `fallbackText` 编号列表，命令参数或交互式 stdin 选择 | 交互终端可显式 y/n 并结构化回传；非交互模式不得自动确认 |
| 不支持交互的平台 | 输出 `fallbackText`，由后续文本消息完成选择 | 输出 `fallbackText`，不得自动执行有副作用的操作 |

`confirmation` 规则：

- token 必须由 core 生成并绑定用户；
- 渠道只回传 token，不读取服务器路径或自行执行文件操作；
- 确认和取消都必须是结构化 `IncomingInteraction`；
- 不支持确认交互的渠道不得默认确认；
- token 必须短时有效且只能消费一次。

---

## 四、Adapter 接口

```ts
interface PlatformAdapter {
  readonly platform: string;
  readonly capabilities: PlatformCapabilities;

  initialize(
    handler: (
      message: IncomingMessage,
      context?: PlatformRequestContext,
    ) => Promise<OutgoingMessage>,
  ): Promise<void>;

  shutdown(): Promise<void>;
}
```

### 4.1 `platform`

要求：

- 全局唯一；
- 小写稳定字符串；
- 发布后不可随意更名，因为它参与身份唯一键；
- 示例：`feishu`、`slack`、`discord`。

### 4.2 请求进度控制面

流式进度不放入 `IncomingMessage`，而通过单次请求上下文传递：

```ts
interface PlatformRequestContext {
  onProgress?: (progress: OutgoingProgress) => Promise<void>;
  requestSecret?: (request: SecretInputRequest) => Promise<string>;
  requestInput?: (request: RequestInputRequest) => Promise<string>;
}

interface OutgoingProgress {
  // 截至当前的完整 assistant 正文快照，不是单个 token
  text: string;
  status?: MessageStatus;
}
```

规则：

- Adapter 支持更新时才提供 `onProgress`；
- Adapter 只有满足认证输入协议时才提供 `requestSecret` / `requestInput`；秘密使用不回显终端或密码表单，选择、文本和 manual code 使用受控请求级表单；
- core 可产生高频快照，渠道必须自行节流、合并和串行更新；
- 进度更新失败不得中止核心模型请求；
- 最终 `OutgoingMessage` 是权威结果，必须覆盖中间快照；
- 思考内容、工具参数和工具输出不默认进入正文流；
- `IncomingMessage` 保持纯数据和可序列化，不携带函数。

### 4.3 `capabilities`

```ts
interface PlatformCapabilities {
  secretInput: boolean;
  requestInput: Array<"select" | "text" | "manual_code">;
  reply: boolean;
  update: boolean;
  richMessage: boolean;
  interactions: Array<"picker" | "confirmation">;
  streaming: boolean;
  files: { receive: boolean; send: boolean };
  images: { receive: boolean; send: boolean };
}
```

当前飞书声明：

```ts
{
  secretInput: true,
  requestInput: ["select", "text", "manual_code"],
  reply: true,
  update: true,
  richMessage: true,
  interactions: ["picker", "confirmation"],
  streaming: true,
  files: { receive: true, send: true },
  images: { receive: true, send: true },
}
```

`secretInput` 和 `requestInput` 只有在渠道实现了独立临时控制面、用户绑定、超时、取消、重放防护和日志隔离时才能声明；控件本身不足以满足要求。认证 prompt 的返回值不得成为普通 `IncomingInteraction`。`streaming` 只有在渠道实现了增量快照更新和节流时才能声明为 `true`。单纯“占位卡片 + 最终整卡更新”仍应声明为 `false`。

### 4.4 `initialize()`

常驻远程渠道必须完成：

1. 初始化 SDK；
2. 注册消息与交互事件；
3. 建立连接或启动 webhook 服务；
4. 把平台事件标准化后调用 handler；
5. 将 `OutgoingMessage` 渲染并发送；
6. 耗时处理不得阻塞平台要求的事件确认窗口。

进程内一次性渠道（如 CLI）可以在单次调用中初始化、提交一个或多个标准消息、渲染结果并立即关闭；不要求常驻监听，也不得因此依赖 daemon。

### 4.5 `shutdown()`

必须：

- 停止接收新事件；
- 优雅关闭连接；
- 清理定时器和渠道缓存；
- 不使用强制终止造成订阅、锁或状态泄漏。

---

## 五、标准数据流

### 5.1 文本消息

```text
平台原始事件
  → Adapter 解析/去重
  → IncomingTextMessage
  → PiService.handleChannelMessage()
  → 身份映射
  → CommandService 或 AgentBackend
  → OutgoingMessage
  → Adapter 渲染/回复/更新
```

### 5.2 原生交互

```text
用户选择平台控件
  → 平台回调
  → Adapter 提取 action/value
  → IncomingInteraction
  → PiService.handleInteraction()
  → 核心业务执行
  → OutgoingMessage
  → Adapter 原地更新或发送结果
```

---

## 六、飞书符合性说明

当前飞书自闭环实现：

| 能力 | 位置 |
|------|------|
| SDK、WS、重连、去重 | `feishu-adapter.ts` |
| p2p 文本、图片、文件过滤与身份提取 | `feishu-adapter.ts` |
| file_key/image_key 下载、格式识别和渠道大小限制 | `feishu-adapter.ts` |
| OutgoingAttachment 上传并回复图片/文件 | `feishu-adapter.ts` |
| replyTo、占位卡片、最终更新、失败降级 | `feishu-adapter.ts` |
| Card 2.0、分割线、灰色备注、picker 与 confirmation 渲染 | `card-renderer.ts` |
| 正文增量卡片更新、1 秒节流、快照合并和串行化 | `feishu-adapter.ts` |
| card.action.trigger 解析 | `feishu-adapter.ts` |
| `model.select`、`model.select.default`、`session.select`、`session.fork`、`session.tree`、`session.tree.confirm`、`file.delivery.confirm`、`file.delivery.cancel`、`thinking.select`、`thinking.select.default`、`settings.toggle`、`models.scope.toggle`、`provider.auth.select`、`provider.logout.select`、`provider.logout.confirm`、`provider.logout.cancel`、`provider.protocol`、`provider.save`、`provider.cancel` 结构化上报 | `feishu-adapter.ts` |

core 只看见：

```ts
{ type: "text", platform: "feishu", channelInstanceId, platformUserId, text }
```

附件消息：

```ts
{ type: "attachment", platform: "feishu", channelInstanceId, platformUserId,
  text?, attachments: [{ type, name, mimeType, size, data }] }
```

或交互：

```ts
{ type: "interaction", platform: "feishu", channelInstanceId, platformUserId,
  action: "model.select" | "session.select" | "session.fork" | "session.tree" |
    "session.tree.confirm" | "file.delivery.confirm" | "file.delivery.cancel" |
    "thinking.select" | "thinking.select.default" | "settings.toggle" | "models.scope.toggle" | "provider.auth.select" | "provider.logout.select" | "provider.logout.confirm" |
    "provider.logout.cancel" | "provider.protocol" | "provider.save" | "provider.cancel",
  value: string }
```

因此当前仍符合“飞书渠道自闭环”的设计，而且比此前拼接命令文本的实现边界更清晰。

---

## 七、渠道装载与启停

- CLI 是内置、本地、按调用启动的渠道，默认可用，但不作为 daemon 的常驻 stdin 监听器。
- 飞书、Slack、Discord 等远程渠道由 daemon 的渠道注册表装载；同一渠道类型可以有多个命名应用实例。
- 每个远程应用实例必须有稳定 `channelInstanceId` 和显式 `enabled` 配置；凭据存在只代表可以启动，不等价于启用。
- 启用但缺少必需配置时 daemon 应明确报错；禁用时不初始化 SDK、不建立连接。
- 所有入口使用同一个 core handler；CLI 不得复制命令、认证或结果降级逻辑。

## 八、新渠道接入步骤

以 Slack 为例：

```text
apps/di/src/channels/slack/
├── slack-adapter.ts
└── block-renderer.ts
```

接入步骤：

1. 实现 `PlatformAdapter`；
2. 定义稳定 `platform = "slack"`；
3. 真实填写 `capabilities`；
4. 接收并标准化文本事件；
5. 把 picker 回调映射为 `IncomingInteraction`；
6. 渲染 `OutgoingMessage`；
7. 实现 `fallbackText` 降级；
8. 注册到 daemon；
9. 通过符合性检查。

---

## 九、符合性检查清单

### 边界

- [ ] 渠道 SDK 只存在于渠道目录和渠道 app 的 package.json
- [ ] core 不引用平台 SDK 或平台原始类型
- [ ] 平台 message/card/thread ID 不进入核心业务接口
- [ ] 命令解析和业务执行不复制到渠道
- [ ] 渠道交互使用结构化 action，不伪造用户文本

### 入站

- [ ] 文本事件转换为 `IncomingTextMessage`
- [ ] 媒体下载后转换为 `IncomingAttachmentMessage`，不向 core 暴露平台资源 key
- [ ] 交互回调转换为 `IncomingInteraction`
- [ ] channelInstanceId 稳定且必填；platformUserId 在该应用实例内稳定且符合平台身份语义
- [ ] 事件及时确认并有去重策略

### 出站

- [ ] 正确使用 `text` 与 `fallbackText`
- [ ] 渠道只上传 `OutgoingAttachment.data`，不接受 core 或用户提供的服务器路径
- [ ] 附件发送失败不会误报发送成功
- [ ] 不支持的 interaction 有文本降级
- [ ] 回复关联和更新逻辑在渠道内完成
- [ ] 富消息格式错误可降级为文本或新消息
- [ ] 流式更新使用完整快照、节流和串行写入，最终结果不会被旧更新覆盖
- [ ] 流式失败只关闭中间更新，不影响最终结果
- [ ] 长度、限流和平台错误有处理策略

### 会话范围

- [ ] 群聊、线程或共享空间不得复用同一用户的私聊 session；Adapter 必须上报稳定 conversation scope
- [ ] direct/group/thread 的 scope ID 必须稳定、非敏感且有长度限制；不得把 chat ID 拼入平台用户 ID
- [ ] 卡片等后续交互必须恢复原消息 scope，不能默认落入私聊或用户默认 session
- [ ] Backend 按 `user + scope` 隔离 runtime、session 目录、队列和 abort；模型、认证、设置、资源与 workspace 仍按用户共享

### 生命周期

- [ ] `initialize()` 在渠道真正可用后才 resolve
- [ ] `shutdown()` 优雅关闭资源
- [ ] 重连、错误和权限问题可观测

---

## 十、协议演进规则

- 当前协议版本：**v1**；
- 新增可选字段属于兼容演进；
- 修改已有字段语义或删除字段必须升级大版本；
- 新增 interaction 类型时，旧渠道必须能使用 `fallbackText`；
- 新增或扩展 files/images/streaming 前，先扩展能力声明和类型，再实现具体渠道；
- `packages/core/src/ports/platform/types.ts` 是代码真源，本文是设计与接入规范，两者必须同步更新。
