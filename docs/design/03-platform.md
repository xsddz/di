# Pi 多用户服务系列（三）：渠道集成

本文档说明如何将 pi agent 扩展到飞书等聊天平台，实现通过机器人进行对话，支持文件收发。适用于 pi 0.84+。本系列的总体设计与决策记录见[总体设计](../overview.md)。
> **文档定位：设计背景。** 本文保留早期方案与推导，不作为当前代码或稳定协议的真源。当前事实见[平台总览](../overview.md)和[功能状态](../feature-status.md)，稳定契约见[协议索引](../protocols/README.md)。


## 概述

pi 本身是一个终端编码工具，不内置飞书支持。但通过 **SDK 模式**，可以轻松实现飞书集成。

当前采用飞书官方 SDK 的 **WebSocket 长连接**接入事件：无需公网回调地址和域名，内网/本地均可部署，事件实时推送。

**当前实现**：单聊文本、图片或文件事件 → `replyTo` 原消息轻量占位卡片 → 身份映射与用户会话 → assistant 正文节流增量更新 → 正常完成或异常后写入最终 Card 2.0。入站图片和文件由飞书下载、通过标准附件协议交给 core，并写入当前用户 `workspace/inbox/`；图片同时作为 pi 原生视觉输入。用户可直接要求助手发送指定工作区文件；Agent 调用 `deliver_file` 创建发送提案，用户确认后由 core 再次安全校验并交给飞书上传。

```
┌─────────────┐     ┌──────────────┐     ┌─────────────┐     ┌─────────────┐
│   飞书用户   │ ──→ │ 飞书开放平台  │ ──→ │  中间服务    │ ──→ │   pi SDK    │
└─────────────┘     └──────────────┘     └─────────────┘     └─────────────┘
                                                                     │
                                                                     ▼
                                                               ┌─────────────┐
                                                               │   AI 模型   │
                                                               └─────────────┘
```

---

## 一、pi 的扩展能力

### 1.1 扩展路径对比

| 方式 | 特点 | 适用场景 |
|------|------|----------|
| **SDK 模式** | TypeScript 完全可控，类型安全 | 生产环境，**推荐** |
| **RPC 模式** | JSON 协议，进程隔离 | 非 Node.js、安全隔离要求高 |
| **Extensions** | 事件拦截、自定义工具 | 增强 pi 内部能力 |

### 1.2 核心架构优势

pi 的关键组件都是**实例级组件**，非全局单例：

| 组件 | 职责 | 隔离方式 |
|------|------|----------|
| `SessionManager` | 会话存储 | `SessionManager.create(cwd, sessionDir)` |
| `ResourceLoader` | 资源加载 | `DefaultResourceLoader({ agentDir })` |
| `ModelRuntime` | 模型 + 认证 | `ModelRuntime.create({ authPath, modelsPath })` |
| `SettingsManager` | 用户偏好 | `SettingsManager.create(cwd, agentDir)` |

**含义**：每个用户可以使用不同的组件实例，存储位置、资源路径都是参数，可动态指定，实现完全隔离。

---

## 二、通用平台适配器接口

渠道接入遵循独立的 [PlatformAdapter v1 协议](../protocols/channel-adapter.md)，代码真源为 `packages/core/src/ports/platform/types.ts`。

核心接口：

```typescript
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

标准入站消息分为文本、附件和交互：

```typescript
type IncomingMessage =
  | IncomingTextMessage
  | IncomingAttachmentMessage
  | IncomingInteraction;

interface IncomingTextMessage {
  type: "text";
  platform: string;
  platformUserId: string;
  displayName?: string;
  text: string;
}

interface IncomingAttachmentMessage {
  type: "attachment";
  platform: string;
  platformUserId: string;
  displayName?: string;
  text?: string;
  attachments: IncomingAttachment[];
}

interface IncomingInteraction {
  type: "interaction";
  platform: string;
  platformUserId: string;
  displayName?: string;
  action: string;
  value: string;
}
```

渠道负责平台原始事件、资源 key 下载和富交互；核心只接收标准化文本、base64 附件或结构化 action。完整职责边界、能力声明、降级策略与接入检查清单见[渠道适配协议](../protocols/channel-adapter.md)。

---

## 三、整体架构

```
┌─────────────────────────────────────────────────────────────────┐
│                        Application Layer                         │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │  AgentBackend                                                ││
│  │  - 接收平台事件                                              ││
│  │  - 管理用户会话 (SessionCache)                               ││
│  │  - 调用 pi 处理消息                                          ││
│  │  - 通过 PlatformAdapter 发送响应                             ││
│  └─────────────────────────────────────────────────────────────┘│
│                              │                                   │
│              ┌───────────────┼───────────────┐                  │
│              ▼               ▼               ▼                  │
│  ┌────────────────┐ ┌────────────────┐ ┌────────────────┐      │
│  │ FeishuAdapter  │ │ SlackAdapter   │ │ DiscordAdapter │      │
│  │                │ │                │ │                │      │
│  │ implements     │ │ implements     │ │ implements     │      │
│  │ PlatformAdapter│ │ PlatformAdapter│ │ PlatformAdapter│      │
│  └────────────────┘ └────────────────┘ └────────────────┘      │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                        pi SDK Layer                              │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │  AgentSession (per user)                                    ││
│  │  - SessionManager (隔离存储)                                 ││
│  │  - ResourceLoader (隔离资源)                                 ││
│  │  - ModelRuntime (隔离的模型与认证)                            ││
│  │  - SettingsManager (隔离的用户偏好)                           ││
│  └─────────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────────┘
```

### 3.1 职责划分

| 层级 | 职责 |
|------|------|
| **PlatformAdapter** | 渠道自闭环：SDK、连接、事件、解析、reply/thread、富消息、回调、媒体与降级 |
| **PiService / CommandService** | 身份映射、文本/交互路由、命令解析鉴权与业务执行 |
| **AgentBackend** | pi 会话创建、缓存、消息串行、模型与上下文管理 |
| **SessionCache** | 会话缓存：用户会话创建、复用、过期清理 |
| **pi SDK** | 核心能力：LLM 调用、工具执行、会话存储 |

### 3.2 数据流

```
用户消息 → 平台事件 → Adapter 标准化 IncomingMessage → PiService
                                                        │
                          ┌─────────────────────────────┴─────────────────────────────┐
                          ▼                                                           ▼
                    CommandService                                                AgentBackend
                          │                                                           │
                          └─────────────────────────────┬─────────────────────────────┘
                                                        ▼
                                              OutgoingMessage
                                                        ▼
                                          Adapter 渲染 / 回复 / 更新
```

---

## 四、文件收发流程

### 4.1 用户发送文件给机器人

```
┌──────────┐     ┌──────────┐     ┌──────────────┐     ┌──────────┐
│   用户    │────>│ 飞书服务器 │────>│ FeishuAdapter │────>│  AgentBackend  │
└──────────┘     └──────────┘     └──────────────┘     └──────────┘
                      │                   │                   │
                      │  事件通知          │                   │
                      │<──────────────────│                   │
                      │                   │                   │
                      │                   │ downloadFile()    │
                      │<─────────────────>│                   │
                      │                   │                   │
                      │                   │ 标准化文件输入     │
                      │                   │──────────────────>│
                      │                   │                   │
                      │                   │                   │ session.prompt()
                      │                   │                   │────────> pi SDK
                      │                   │                   │
                      │                   │                   │<─────── AI 分析
                      │                   │                   │
                      │                   │<──────────────────│ OutgoingMessage
                      │                   │                   │
                      │<──────────────────│                   │
                      │  文本回复          │                   │
```

**处理步骤**：

1. **接收事件**：飞书推送文件消息事件到你的服务
2. **下载文件**：FeishuAdapter 使用飞书 SDK 和 file_key/image_key 下载到内存并执行渠道大小限制
3. **标准化输入**：上报 `IncomingAttachmentMessage`，不把平台 key 或服务器路径暴露给 core
4. **安全落盘与调用 pi**：core 二次校验后写入用户 `workspace/inbox/`；图片作为原生视觉输入，文件可由工作区工具读取
5. **发送回复**：核心返回结构化 OutgoingMessage，FeishuAdapter 决定发送文本、卡片或文件

### 4.2 机器人发送文件给用户

**场景**：AI 生成了代码文件、报告等。

```
┌──────────┐                                        ┌──────────┐
│   用户    │                                        │  AgentBackend  │
└──────────┘                                        └──────────┘
                                                          │
                                                          │ session.prompt()
                                                          │────────> pi SDK
                                                          │
                                                          │ tool_result (write)
                                                          │<──────── 检测到文件创建
                                                          │
                                                          │ readFile()
                                                          │<───────> 文件系统
                                                          │
                                                          │ adapter.sendFile()
                                                          │────────> FeishuAdapter
                                                          │
                                                          │ uploadFile()
                                                          │<───────> 飞书服务器
                                                          │
                                                          │ sendFileMessage()
                                                          │────────> 飞书服务器
                                                          │
┌──────────┐                                        ┌──────────┐
│   用户    │<─────────── 收到文件 ─────────────────│          │
└──────────┘                                        └──────────┘
```

**触发条件**：

- AI 调用 `write` 工具创建了文件
- AI 生成了报告、图表等需要以文件形式发送的内容
- 用户明确请求导出某个文件

**实现方式**：订阅会话事件，从工具调用结果中检测文件创建（`write` 工具的 tool_result），读取文件后通过适配器上传发送。

---

## 五、用户会话隔离

### 5.1 隔离矩阵

| 类别 | 隔离组件 | 隔离方式 |
|------|----------|----------|
| 会话 | `SessionManager` | 每用户独立 `sessionDir` |
| 资源 | `ResourceLoader` | 每用户独立 `agentDir` |
| 模型与认证 | `ModelRuntime` | 每用户独立 `auth.json` / `models.json` / `models-store.json` |
| 偏好 | `SettingsManager` | 每用户独立 `settings.json` |

详细的隔离机制和目录结构请参考[架构方案](./01-architecture.md)。

### 5.2 会话创建核心代码

```typescript
import {
  createAgentSession,
  SessionManager,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

async function createUserSession(userId: string, cwd: string) {
  const agentDir = `/data/homes/${userId}/.pi/agent`;

  const { session } = await createAgentSession({
    sessionManager: SessionManager.create(cwd, `${agentDir}/sessions`),
    settingsManager: SettingsManager.create(cwd, agentDir),
    modelRuntime: await ModelRuntime.create({
      authPath: `${agentDir}/auth.json`,
      modelsPath: `${agentDir}/models.json`,
      modelsStorePath: `${agentDir}/models-store.json`,
      refreshOnCreate: false,
    }),
    resourceLoader: await (async () => {
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
      });
      await loader.reload();
      return loader;
    })(),
  });

  return session;
}
```

### 5.3 会话缓存策略

| 策略 | 说明 |
|------|------|
| **缓存复用** | 用户会话保存在内存中，下次请求直接复用 |
| **过期清理** | 30 分钟无访问自动调用 `session.dispose()` 释放资源 |
| **惰性创建** | 首次消息时创建会话，而非预先创建 |

### 5.4 配置加载

用户配置加载采用「全局共享 + 用户覆盖」策略，详见[配置管理](./02-config.md)。

---

## 六、飞书适配器关键点

### 6.1 需要实现的权限

以飞书开放平台实际可申请的权限范围为准，典型需要：

| 权限 | 用途 |
|------|------|
| `im:message`（接收与发送单聊、群组消息） | 获取与发送消息 |
| `im:message:send_as_bot` | 以应用身份发消息 |
| `im:resource` | 获取与上传消息中的资源文件（图片/文件） |

> 具体权限标识以[飞书开放平台](https://open.feishu.cn/document/)当前文档为准，落地前逐项核对。

### 6.2 流式回复支持

飞书支持消息更新，可实现流式回复：

| 步骤 | API |
|------|-----|
| 1. 回复原消息并发送初始状态卡片 | `im.message.reply`（SDK `send(..., { replyTo })`） |
| 2. 更新消息卡片内容 | `im.message.patch`（SDK `updateCard()`） |
| 3. 完成流式 | 无需额外操作 |

配合 `session.subscribe()` 的 `message_update` / `text_delta` 事件，可实现打字机效果（注意 patch 有频率限制，建议按批次节流更新）。

### 6.3 文件处理

| 操作 | 飞书 API |
|------|----------|
| 下载图片 | `im.image.get` |
| 下载文件 | `im.file.get` |
| 上传图片 | `im.image.create` |
| 上传文件 | `im.file.create` |

### 6.4 命令交互（卡片）

命令系统采用「核心执行 + 渠道渲染」分离：CommandService 返回结构化结果，飞书 Adapter 自闭环实现呈现与交互收集：

| 结构化结果 | 飞书实现 |
|-----------|----------|
| `text` | Card 2.0 主内容区（不支持卡片的渠道降级为文本） |
| `picker`（选择） | `select_static` 下拉选择，回调走 `card.action.trigger` |
| `confirmation`（确认） | Card 2.0 确认/取消按钮，当前用于文件发送提案 |
| `file` | 入站文件分析与用户确认后的出站发送均已实现 |
| `confirm` | 卡片确认按钮（待实现） |

不支持卡片的渠道可降级为「编号列表 + 回复序号」。命令迁移映射详见[总体设计](../overview.md)。

---

## 七、扩展其他平台

### 7.1 扩展流程

```
1. 实现 PlatformAdapter v1
   ├── 定义稳定平台标识 (platform)
   ├── 真实声明 capabilities
   ├── 标准化 IncomingTextMessage / IncomingInteraction
   ├── 渲染 OutgoingMessage / fallbackText / picker
   └── 自闭环完成回复、更新、回调、媒体和降级

2. 注册到 daemon
   adapter.initialize((message) => service.handleChannelMessage(message));

3. 执行符合性检查
   见 protocols/channel-adapter.md
```

### 7.2 平台差异处理

| 功能 | 飞书 | Slack | Discord |
|------|------|-------|---------|
| 文本消息 | ✅ | ✅ | ✅ |
| 图片消息 | ✅ | ✅ | ✅ |
| 文件消息 | ✅ | ✅ | ✅ |
| 流式回复 | ✅ patch | ✅ update | ⚠️ 需分段发送 |
| 事件推送 | WebSocket | WebSocket | WebSocket/HTTP |

---

## 八、参考资源

- [总体设计](../overview.md)
- pi SDK 文档（随包发布）：`pi-coding-agent/docs/sdk.md`
- pi 扩展开发指南（随包发布）：`pi-coding-agent/docs/extensions.md`
- [架构方案](./01-architecture.md)
- [配置管理](./02-config.md)
- [飞书开放平台文档](https://open.feishu.cn/document/)
- [飞书 Node.js SDK](https://github.com/larksuite/node-sdk)
