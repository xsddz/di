# 渠道适配协议（PlatformAdapter v1）

本文档定义核心服务与飞书、Slack、Discord、桌面端等外部渠道之间的稳定边界。实现一个新渠道时，应以本文和 `packages/core/src/adapter/types.ts` 为准。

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
apps/daemon/src/channels/feishu/
```

`packages/core` 禁止依赖 `@larksuiteoapi/node-sdk` 或出现飞书 message_id、card schema 等类型。

### 2.2 核心职责

| 类别 | core 职责 |
|------|-----------|
| 身份 | `platform + platformUserId → internal userId` |
| 用户空间 | 家目录和配置隔离 |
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
packages/core/src/adapter/types.ts
```

### 3.1 入站文本

```ts
interface IncomingTextMessage {
  type: "text";
  platform: string;
  platformUserId: string;
  displayName?: string;
  text: string;
}
```

渠道必须：

- 将平台原始消息转成纯文本；
- 移除平台专属的机器人 mention 占位符；
- 使用稳定平台用户 ID；
- 空消息在渠道层过滤或交给核心返回空消息提示。

### 3.2 入站附件

```ts
interface IncomingAttachmentMessage {
  type: "attachment";
  platform: string;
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
  platformUserId: string;
  displayName?: string;
  action: string;
  value: string;
}
```

当前稳定动作：

| action | value | 说明 |
|--------|-------|------|
| `model.select` | `provider/modelId` | 切换用户当前模型 |
| `model.select.default` | `provider/modelId` | 使用 pi 持久化语义切换并保存默认模型 |
| `session.select` | 完整 session ID | 恢复当前用户的一条历史会话 |
| `session.fork` | 当前会话中的用户消息 entry ID | 从该用户消息之前创建独立会话 |
| `session.tree` | 当前会话树节点 entry ID | 选择准备切换到的树节点 |
| `session.tree.confirm` | `<entryId>|no-summary` 或 `<entryId>|summarize` | 确认是否生成被放弃分支的摘要并执行切换 |
| `file.delivery.confirm` | 一次性文件发送 token | 确认并消费文件发送提案 |
| `file.delivery.cancel` | 一次性文件发送 token | 取消并失效文件发送提案 |
| `thinking.select` | `off/minimal/low/medium/high/xhigh/max` 中当前模型支持的一项 | 切换当前会话思考等级 |
| `thinking.select.default` | 当前模型支持的思考等级 | 使用 pi 持久化语义保存全局默认思考等级 |
| `settings.toggle` | `<safe-setting>|on/off` | 调用 pi setter 修改聊天服务安全白名单设置 |
| `models.scope.toggle` | `provider/modelId` 或 `__page__:*` / `__save__` / `__reset_save__` | 切换、翻页、保存或重置 pi enabledModels 作用域 |
| `auth.login.select` | provider ID | 选择 pi 注册的认证供应商并继续安全登录流程 |
| `auth.logout.select` | provider ID | 选择要删除已保存凭据的供应商 |
| `auth.logout.confirm` | provider ID | 调用 pi logout 删除该用户存储凭据 |
| `auth.logout.cancel` | provider ID | 取消退出登录 |
| `provider.protocol` | `token|api` | 自定义端点无法自动判定时选择 pi 底层兼容协议 |
| `provider.save` | 一次性供应商配置 token | 确认并写入当前用户 models.json |
| `provider.cancel` | 一次性供应商配置 token | 取消并失效待保存配置 |

**禁止做法**：渠道把交互拼成 `/model xxx` 文本回灌核心。渠道必须上报结构化 action，核心统一执行。

新增动作流程：

1. 在 core 定义动作名称和 value 语义；
2. 在 `PiService.handleInteraction()` 实现业务；
3. 各渠道按自身控件映射该动作；
4. 文本渠道提供等价命令或编号降级；
5. 更新本文动作表。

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
}
```

渠道映射建议：

| 渠道 | Picker | Confirmation |
|------|--------|--------------|
| 飞书 | Card 2.0 `select_static` | Card 2.0 主按钮 + 取消按钮，回调走 `card.action.trigger` |
| Slack | Block Kit `static_select` | Block Kit actions 按钮 |
| Discord | String Select Menu | Buttons |
| CLI | 打印 `fallbackText` 编号列表，用户输入命令 + 序号 | 不消费 token，只显示无法确认的 `fallbackText` |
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
}

interface OutgoingProgress {
  // 截至当前的完整 assistant 正文快照，不是单个 token
  text: string;
  status?: MessageStatus;
}
```

规则：

- Adapter 支持更新时才提供 `onProgress`；
- core 可产生高频快照，渠道必须自行节流、合并和串行更新；
- 进度更新失败不得中止核心模型请求；
- 最终 `OutgoingMessage` 是权威结果，必须覆盖中间快照；
- 思考内容、工具参数和工具输出不默认进入正文流；
- `IncomingMessage` 保持纯数据和可序列化，不携带函数。

### 4.3 `capabilities`

```ts
interface PlatformCapabilities {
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
  reply: true,
  update: true,
  richMessage: true,
  interactions: ["picker", "confirmation"],
  streaming: true,
  files: { receive: true, send: true },
  images: { receive: true, send: true },
}
```

`streaming` 只有在渠道实现了增量快照更新和节流时才能声明为 `true`。单纯“占位卡片 + 最终整卡更新”仍应声明为 `false`。

### 4.4 `initialize()`

必须完成：

1. 初始化 SDK；
2. 注册消息与交互事件；
3. 建立连接或启动 webhook 服务；
4. 把平台事件标准化后调用 handler；
5. 将 `OutgoingMessage` 渲染并发送；
6. 耗时处理不得阻塞平台要求的事件确认窗口。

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
  → CommandService 或 ChatService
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
| `model.select`、`model.select.default`、`session.select`、`session.fork`、`session.tree`、`session.tree.confirm`、`file.delivery.confirm`、`file.delivery.cancel`、`thinking.select`、`thinking.select.default`、`settings.toggle`、`models.scope.toggle`、`auth.login.select`、`auth.logout.select`、`auth.logout.confirm`、`auth.logout.cancel`、`provider.protocol`、`provider.save`、`provider.cancel` 结构化上报 | `feishu-adapter.ts` |

core 只看见：

```ts
{ type: "text", platform: "feishu", platformUserId, text }
```

附件消息：

```ts
{ type: "attachment", platform: "feishu", platformUserId,
  text?, attachments: [{ type, name, mimeType, size, data }] }
```

或交互：

```ts
{ type: "interaction", platform: "feishu", platformUserId,
  action: "model.select" | "session.select" | "session.fork" | "session.tree" |
    "session.tree.confirm" | "file.delivery.confirm" | "file.delivery.cancel" |
    "thinking.select" | "thinking.select.default" | "settings.toggle" | "models.scope.toggle" | "auth.login.select" | "auth.logout.select" | "auth.logout.confirm" |
    "auth.logout.cancel" | "provider.protocol" | "provider.save" | "provider.cancel",
  value: string }
```

因此当前仍符合“飞书渠道自闭环”的设计，而且比此前拼接命令文本的实现边界更清晰。

---

## 七、新渠道接入步骤

以 Slack 为例：

```text
apps/daemon/src/channels/slack/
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

## 八、符合性检查清单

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
- [ ] platformUserId 稳定且符合平台身份语义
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

### 生命周期

- [ ] `initialize()` 在渠道真正可用后才 resolve
- [ ] `shutdown()` 优雅关闭资源
- [ ] 重连、错误和权限问题可观测

---

## 九、协议演进规则

- 当前协议版本：**v1**；
- 新增可选字段属于兼容演进；
- 修改已有字段语义或删除字段必须升级大版本；
- 新增 interaction 类型时，旧渠道必须能使用 `fallbackText`；
- 新增或扩展 files/images/streaming 前，先扩展能力声明和类型，再实现具体渠道；
- `packages/core/src/adapter/types.ts` 是代码真源，本文是设计与接入规范，两者必须同步更新。
