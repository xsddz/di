# Pi 多用户服务系列（一）：架构方案

本文档分析如何基于 pi 构建多用户对话服务，实现用户专属空间的完整隔离与管理。适用于 pi 0.84+。本系列的总体设计与决策记录见[总体设计](../overview.md)。
> **文档定位：设计背景。** 本文保留早期方案与推导，不作为当前代码或稳定协议的真源。当前事实见[平台总览](../overview.md)和[功能状态](../feature-status.md)，稳定契约见[协议索引](../protocols/README.md)。


---

## 一、pi 的多用户支持现状

### 1.1 pi 的定位

**pi 本身是一个单用户工具，不是多用户服务。**

pi 的设计目标是：
- 个人开发者的终端编程助手
- 可嵌入的 SDK，供其他应用集成
- 轻量、极简、可扩展

### 1.2 pi 的四种运行模式

| 模式 | 命令 | 多用户支持 |
|------|------|------------|
| Interactive | `pi` | ❌ 单用户 |
| Print | `pi -p "问题"` | ❌ 非交互，但仍保存会话文件 |
| RPC | `pi --mode rpc` | ⚠️ 需外部封装 |
| SDK | `import { createAgentSession }` | ✅ 完全可控 |

### 1.3 结论

| 问题 | 答案 |
|------|------|
| pi 当前是否支持多用户？ | ❌ 原生不支持 |
| 是否需要重新开发服务？ | ✅ 是的，需要在 pi 之上封装一层 |
| pi 能否作为底层支持多用户？ | ✅ 可以，通过 SDK 模式 |

---

## 二、多用户服务的整体架构

### 2.1 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│                 你需要开发的服务层（Daemon）                  │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  • PlatformAdapter 渠道接入（飞书 WS 长连接）         │   │
│  │  • 用户身份映射（IdentityService）                   │   │
│  │  • 用户专属空间管理（UserSpace）                     │   │
│  │  • 会话路由/命令系统/管理服务（AgentBackend 等）       │   │
│  │  • WebSocket JSON-RPC API（为桌面端预留）             │   │
│  └─────────────────────────────────────────────────────┘   │
│                           │                                 │
│           ┌───────────────┼───────────────┐                │
│           ▼               ▼               ▼                │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐       │
│  │ Alice        │ │ Bob          │ │ Charlie      │       │
│  │              │ │              │ │              │       │
│  │ SessionMgr   │ │ SessionMgr   │ │ SessionMgr   │       │
│  │ ResourceLdr  │ │ ResourceLdr  │ │ ResourceLdr  │       │
│  │ ModelRuntime │ │ ModelRuntime │ │ ModelRuntime │       │
│  │ SettingsMgr  │ │ SettingsMgr  │ │ SettingsMgr  │       │
│  └──────────────┘ └──────────────┘ └──────────────┘       │
│                           │                                 │
└───────────────────────────┼─────────────────────────────────┘
                            ▼
┌─────────────────────────────────────────────────────────────┐
│                      用户专属空间                            │
│         /data/homes/u_a1b2c3/  /data/homes/u_d4e5f6/  ...   │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 职责划分

**pi 的定位**：底层能力提供方
- LLM 调用与管理（`ModelRuntime` 统一负责模型与认证）
- 工具执行（read、bash、edit、write 等）
- 会话存储与资源加载

**你的服务层职责**：
- 用户身份映射（渠道身份 → 内部 user_id，自动开通家目录）
- 渠道接入（PlatformAdapter，当前飞书 WS 长连接）
- 用户专属空间管理（创建、隔离、清理）
- 会话路由、命令系统、管理服务
- WebSocket API（为桌面客户端与控制台预留）

**命令实现约束**：

1. pi 已有且适用于非终端渠道的命令，服务层只做参数校验、权限控制和渠道交互适配，执行必须落到 pi 公共 API，并保持 pi 的当前会话/默认值、持久化、模型作用域、认证和会话树语义。
2. pi 的终端/TUI 专属命令不直接搬运。除非渠道能提供安全且真实的等价能力，否则不注册同名命令，也不返回伪成功。
3. 只有 pi 没有的多用户或渠道服务能力才由 DI 实现；DI 扩展必须继续兼容 pi 的 `settings.json`、`models.json`、`auth.json` 和 session JSONL，不创建平行配置体系。
4. 渠道交互始终上报结构化 action。Adapter 不把选择器操作伪造成 slash-command 文本；由 core 将 action 映射到同一命令实现。

### 2.3 集成路径

| 路径 | 特点 | 适用场景 |
|------|------|----------|
| SDK 集成 | pi 作为 npm 包引入，完全可控 | 推荐，大多数场景 |
| RPC 封装 | pi 独立进程，JSON 协议进程隔离 | 非 Node.js 技术栈、安全隔离要求极高 |

**服务自身的入口方式**：CLI（一次性任务等）直接 import 核心模块，不经过 daemon；桌面客户端（规划）通过 WebSocket API 接入。详见[总体设计](../overview.md)。

---

## 三、用户专属空间

### 3.1 设计理念

用户专属空间采用类似 Linux 用户家目录的设计理念：

- 每个用户拥有独立的"家目录"
- pi 相关的配置和数据存放在 `.pi/` 隐藏目录中
- 用户的项目、文档等存放在其他目录中
- 工作目录（cwd）由用户指定，独立于配置目录

### 3.2 目录结构

```
/data/
├── users.json                           # 用户与身份映射存储（MVP：JSON 文件）
├── config/                              # 全局配置（管理员维护）
│   ├── models.json                      # 全局模型池（所有用户共享）
│   └── auth.json                        # 全局 API Key（共享额度）
│
└── homes/                               # 所有用户的根目录
    ├── u_a1b2c3/                        # Alice（目录名为内部 user_id）
    │   ├── .pi/                         # pi 系统目录（隐藏）
    │   │   └── agent/                   # 对应默认的 ~/.pi/agent
    │   │       ├── sessions/            # 会话数据（.jsonl 文件）
    │   │       ├── skills/              # 用户技能
    │   │       ├── extensions/          # 用户扩展
    │   │       ├── prompts/             # 用户提示模板
    │   │       ├── themes/              # 用户主题
    │   │       ├── AGENTS.md            # 用户上下文文件
    │   │       ├── models.json          # 用户自定义 provider（可选）
    │   │       ├── models-store.json    # 模型目录缓存（自动生成）
    │   │       ├── settings.json        # 用户设置（含 defaultModel、packages）
    │   │       ├── auth.json            # 用户 API Key（个人额度）
    │   │       ├── npm/                 # 用户安装的 npm 包
    │   │       └── git/                 # 用户安装的 git 包
    │   └── workspace/                   # 工作区：对话中文件操作的默认 cwd
    │
    └── u_d4e5f6/                        # Bob
        ├── .pi/agent/
        │   ├── sessions/
        │   └── auth.json
        └── workspace/
```

**目录名使用内部 user_id**（如 `u_a1b2c3`），不使用平台 ID——平台身份（飞书 open_id）通过身份映射存储关联到内部 user_id，详见[总体设计](../overview.md)。

**全局 vs 用户 API Key**：
- 全局 `auth.json`：共享 API Key，所有用户使用统一额度
- 用户 `auth.json`：用户自己的 API Key，使用个人额度（优先）

**配置优先级与合并策略**：详见[配置管理](./02-config.md)。

### 3.3 完整隔离矩阵

| 类别 | 内容 | 文件位置 | 隔离组件 | 隔离方式 |
|------|------|----------|----------|----------|
| **会话** | 对话历史 | `.pi/agent/sessions/` | SessionManager | `SessionManager.create(cwd, sessionDir)` |
| **资源** | skills | `.pi/agent/skills/` | ResourceLoader | `DefaultResourceLoader({ agentDir })` |
| | extensions | `.pi/agent/extensions/` | ResourceLoader | 同上 |
| | prompts | `.pi/agent/prompts/` | ResourceLoader | 同上 |
| | themes | `.pi/agent/themes/` | ResourceLoader | 同上 |
| | AGENTS.md | `.pi/agent/AGENTS.md` | ResourceLoader | 同上 |
| | system prompt | 代码指定或文件 | ResourceLoader | `systemPromptOverride()` |
| **模型与认证** | 自定义模型 | `.pi/agent/models.json` | ModelRuntime | `ModelRuntime.create({ modelsPath })` |
| | 模型目录缓存 | `.pi/agent/models-store.json` | ModelRuntime | `ModelRuntime.create({ modelsStorePath })` |
| | API 密钥、OAuth | `.pi/agent/auth.json` | ModelRuntime | `ModelRuntime.create({ authPath })` 或注入自定义 `CredentialStore` |
| **设置** | 默认模型等偏好 | `.pi/agent/settings.json` | SettingsManager | `SettingsManager.create(cwd, agentDir)` |
| **包** | npm 包 | `.pi/agent/npm/` | Settings | settings.json 的 `packages` 配置 |
| | git 包 | `.pi/agent/git/` | Settings | 同上 |
| **TUI** | 快捷键 | `.pi/agent/keybindings.json` | N/A | ❌ 仅 TUI 模式，SDK 不适用 |

**说明**：
- ✅ 完全隔离：通过组件实例化实现，每个用户独立的配置
- ⚠️ 间接隔离：通过其他配置的隔离自动实现
- ❌ 不适用：仅用于特定模式，SDK 模式不需要

### 3.4 Packages 说明

**Packages** 是 pi 的资源打包和分发机制，用于将 extensions、skills、prompts、themes 打包成可分发的单元。

**安装方式**：
```bash
pi install npm:pi-skills                    # npm 包
pi install git:github.com/user/repo@v1      # git 仓库
pi install ./local-package                  # 本地路径
```

**安装位置**：
- 用户级：`~/.pi/agent/npm/` 或 `~/.pi/agent/git/`
- 项目级：`.pi/npm/` 或 `.pi/git/`

**配置存储**（在 settings.json 中）：
```json
{
  "packages": [
    "npm:pi-skills",
    "git:github.com/user/custom-skills@v1"
  ]
}
```

**多用户隔离**：不同用户有不同的 agentDir 和 settings.json，因此加载的 packages 自动隔离。

### 3.5 工作目录与配置目录分离

| 目录 | 用途 | 说明 |
|------|------|------|
| 用户家目录 | `/data/homes/{userId}` | 用户的世界边界，所有操作在此进行 |
| pi 配置目录 | `/data/homes/{userId}/.pi/agent` | pi 相关配置和数据 |
| 工作区 | `/data/homes/{userId}/workspace` | 对话中文件操作的默认 cwd |

**关键点**：
- cwd 默认为家目录下的 `workspace/`，**不能指定家目录之外的路径**（家目录即用户的世界范围）
- 对话期间 agent 创建的文件存储在工作区中
- pi 配置与用户项目完全分离，避免冲突

---

## 四、隔离机制

### 4.1 核心原理

pi 的关键组件都是**实例级组件**，不是全局单例：

```typescript
const { session } = await createAgentSession({
  sessionManager: ...,       // 控制会话存储位置
  resourceLoader: ...,       // 控制资源加载
  modelRuntime: ...,         // 控制模型配置与认证
  settingsManager: ...,      // 控制用户偏好设置
});
```

**关键含义**：
- 每个用户可以使用不同的组件实例
- 存储位置、资源路径都是参数，可动态指定
- 不同用户的配置和数据完全隔离

### 4.2 会话隔离

**组件**：SessionManager

```typescript
import { SessionManager } from "@earendil-works/pi-coding-agent";

// 用户专属会话目录
const sessionDir = `/data/homes/${userId}/.pi/agent/sessions`;

const sessionManager = SessionManager.create(cwd, sessionDir);
```

**隔离内容**：
- 对话历史（`.jsonl` 格式，按 cwd 路径分目录存储）
- 会话状态
- 会话元数据

### 4.3 资源隔离

**组件**：ResourceLoader（DefaultResourceLoader）

```typescript
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

const agentDir = `/data/homes/${userId}/.pi/agent`;

const loader = new DefaultResourceLoader({
  cwd,                          // 工作目录（必填）
  agentDir,                     // 资源目录（必填），加载其下 skills/、extensions/、prompts/ 等
  settingsManager,              // 可选：复用设置管理器
  systemPromptOverride: ...,    // 可选：自定义系统提示词
});

await loader.reload();
```

**隔离内容**：

| 资源 | 加载位置 | Override 方式 |
|------|----------|---------------|
| skills | `{agentDir}/skills/` | `skillsOverride` |
| extensions | `{agentDir}/extensions/` | `extensionsOverride` / `additionalExtensionPaths` |
| prompts | `{agentDir}/prompts/` | `promptsOverride` / `additionalPromptTemplatePaths` |
| themes | `{agentDir}/themes/` | `themesOverride` / `additionalThemePaths` |
| AGENTS.md | `{agentDir}/AGENTS.md` | `agentsFilesOverride` |
| settings.json | `{agentDir}/settings.json` | 通过传入 settingsManager 控制 |
| system prompt | 自定义 | `systemPromptOverride` |

**注意**：传入自定义 `resourceLoader` 后，`createAgentSession` 的 `cwd`/`agentDir` 参数不再控制资源发现（仍影响会话命名和工具路径解析）。

### 4.4 模型与认证隔离

**组件**：ModelRuntime（模型配置、提供商、认证的统一入口）

```typescript
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const agentDir = `/data/homes/${userId}/.pi/agent`;

const modelRuntime = await ModelRuntime.create({
  // 认证存储：用户 auth.json（API 密钥、OAuth 令牌）
  authPath: `${agentDir}/auth.json`,
  // 自定义模型配置：用户 models.json（可选，不存在时传 null 禁用）
  modelsPath: `${agentDir}/models.json`,
  // 模型目录缓存：按用户隔离，避免共享缓存串号
  modelsStorePath: `${agentDir}/models-store.json`,
  // 服务端集成建议关闭创建时的网络刷新
  refreshOnCreate: false,
});
```

**隔离内容**：

| 文件 | 内容 | 隔离方式 |
|------|------|----------|
| `auth.json` | API 密钥、OAuth 令牌 | `ModelRuntime.create({ authPath })` |
| `models.json` | 自定义模型、提供商配置 | `ModelRuntime.create({ modelsPath })` |
| `models-store.json` | 远程模型目录缓存 | `ModelRuntime.create({ modelsStorePath })` |
| `settings.json` | 默认模型、thinking level 等 | `SettingsManager.create(cwd, agentDir)` |

**认证解析优先级**（由 ModelRuntime 自动处理）：
1. Runtime override（`modelRuntime.setRuntimeApiKey()`，不持久化）
2. `auth.json` 中的存储凭证（API Key 或 OAuth 令牌）
3. 环境变量（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 等）
4. Fallback resolver（models.json 中自定义 provider 的 key）

### 4.5 设置隔离

**组件**：SettingsManager

```typescript
import { SettingsManager } from "@earendil-works/pi-coding-agent";

const settingsManager = SettingsManager.create(cwd, agentDir);

// 读取
settingsManager.getDefaultModel();     // string | undefined
settingsManager.getDefaultProvider();  // string | undefined

// 修改并持久化
settingsManager.setDefaultModelAndProvider("anthropic", "claude-sonnet-4-5");
await settingsManager.flush();
```

### 4.6 安全边界：工具层隔离

家目录边界对不同工具的约束力不同，必须区别对待：

| 工具 | 约束方式 |
|------|----------|
| read / edit / write | 传入 cwd + 服务层路径前缀校验（所有路径必须位于该用户家目录内） |
| bash | ⚠️ 任意命令执行，**不受 cwd 约束**，需额外措施 |

**bash 工具的防护梯度**：

| 档位 | 方案 | 阶段 |
|------|------|------|
| 轻 | 自定义 bash 包装：路径前缀校验 + 危险命令黑名单 + 会话审计日志 | MVP |
| 中 | 每用户降权系统身份执行（类似 Linux 多用户） | 演进 |
| 重 | 每用户容器/chroot，或 pi RPC 模式独立进程 | 远期 |

**底线要求**：任何用户不能读写其他用户的家目录。`!command` shell 直通在服务端禁用。

---

## 五、存储方案

### 5.1 方案一：本地文件系统

**特点**：完全复用 pi 的默认行为，只需替换路径。

**实现**：

```typescript
async function createUserSession(userId: string, cwd: string) {
  const userHome = `/data/homes/${userId}`;
  const agentDir = `${userHome}/.pi/agent`;

  // 1. 会话管理器
  const sessionManager = SessionManager.create(cwd, `${agentDir}/sessions`);

  // 2. 设置管理器
  const settingsManager = SettingsManager.create(cwd, agentDir);

  // 3. 模型运行时（认证 + 模型配置统一入口）
  const modelRuntime = await ModelRuntime.create({
    authPath: `${agentDir}/auth.json`,
    modelsPath: `${agentDir}/models.json`,
    modelsStorePath: `${agentDir}/models-store.json`,
    refreshOnCreate: false,
  });

  // 4. 资源加载器
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
  });
  await loader.reload();

  // 5. 创建会话
  const { session } = await createAgentSession({
    sessionManager,
    resourceLoader: loader,
    settingsManager,
    modelRuntime,
  });

  return session;
}
```

**优点**：
- 实现最简单，零额外依赖
- 自动持久化，服务重启可恢复
- 完全复用 pi 的文件格式

**缺点**：
- 不支持分布式部署
- 查询能力弱（需要遍历文件）

**适用场景**：单机部署、快速验证、中小规模用户

---

### 5.2 方案二：云端数据库

**特点**：将配置和数据存储在数据库中，支持分布式。

**实现**：

```typescript
const activeSessions = new Map<string, AgentSession>();

async function getUserSession(userId: string, cwd: string) {
  const cacheKey = `${userId}:${cwd}`;

  if (activeSessions.has(cacheKey)) {
    return activeSessions.get(cacheKey);
  }

  // 从数据库加载用户配置
  const userConfig = await db.query(
    'SELECT * FROM user_configs WHERE userId = ?',
    [userId]
  );

  // 模型运行时：内存凭证 + 数据库中的 API Key
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),   // 来自 @earendil-works/pi-ai
    modelsPath: null,                             // 不读文件，用注入的配置
  });
  if (userConfig.apiKeys) {
    for (const [provider, key] of Object.entries(userConfig.apiKeys)) {
      await modelRuntime.setRuntimeApiKey(provider, key);  // 不持久化
    }
  }

  // 资源加载器（使用 override 从数据库加载）
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: `/tmp/empty-agent-dir`,   // 无文件资源时的占位目录
    settingsManager: SettingsManager.inMemory(),
    skillsOverride: (current) => ({
      skills: [...current.skills, ...(userConfig.skills || [])],
      diagnostics: current.diagnostics,
    }),
    promptsOverride: (current) => ({
      prompts: [...current.prompts, ...(userConfig.prompts || [])],
      diagnostics: current.diagnostics,
    }),
    systemPromptOverride: () => userConfig.systemPrompt || undefined,
  });
  await loader.reload();

  // 内存会话 + 恢复历史消息
  const { session } = await createAgentSession({
    sessionManager: SessionManager.inMemory(),
    resourceLoader: loader,
    modelRuntime,
  });

  const history = await db.query(
    'SELECT messages FROM sessions WHERE userId = ? ORDER BY updatedAt DESC LIMIT 1',
    [userId]
  );
  if (history?.messages) {
    session.agent.state.messages = JSON.parse(history.messages);
  }

  // 持久化钩子
  session.subscribe(async (event) => {
    if (event.type === "agent_end") {
      await db.upsert('sessions',
        { userId },
        { messages: JSON.stringify(session.messages), updatedAt: Date.now() }
      );
    }
  });

  // 缓存会话 + 超时清理
  activeSessions.set(cacheKey, session);
  setTimeout(() => {
    if (activeSessions.get(cacheKey) === session) {
      activeSessions.delete(cacheKey);
      session.dispose();
    }
  }, 30 * 60 * 1000);

  return session;
}
```

**优点**：
- 支持分布式部署
- 查询能力强（SQL 查询）
- 便于管理和分析

**缺点**：
- 实现复杂度较高
- 需要自定义持久化逻辑
- 运行时依赖数据库

**适用场景**：分布式部署、企业级应用、大规模用户

---

### 5.3 方案三：混合模式

**特点**：共享资源用文件，用户专属配置用数据库。

**实现**：

```typescript
async function createUserSession(userId: string, cwd: string) {
  // 共享资源目录
  const sharedDir = '/data/shared';

  // 从数据库加载用户专属配置
  const userConfig = await db.query(
    'SELECT * FROM user_configs WHERE userId = ?',
    [userId]
  );

  // 用户会话目录（文件存储）
  const sessionDir = `/data/sessions/${userId}`;

  // 模型运行时：共享 models.json + 用户 API Key（运行时注入）
  const modelRuntime = await ModelRuntime.create({
    modelsPath: `${sharedDir}/models.json`,
    modelsStorePath: `${sharedDir}/models-store.json`,
    refreshOnCreate: false,
  });
  if (userConfig.apiKey) {
    await modelRuntime.setRuntimeApiKey(userConfig.provider, userConfig.apiKey);
  }

  // 资源加载器：共享文件 + 用户数据库配置
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: sharedDir,  // 共享资源
    additionalExtensionPaths: [`${sharedDir}/extensions`],

    // 用户专属技能（数据库）
    skillsOverride: (current) => ({
      skills: [...current.skills, ...(userConfig.skills || [])],
      diagnostics: current.diagnostics,
    }),

    // 用户专属提示词
    promptsOverride: (current) => ({
      prompts: [...current.prompts, ...(userConfig.prompts || [])],
      diagnostics: current.diagnostics,
    }),

    // 用户专属系统提示词
    systemPromptOverride: () => userConfig.systemPrompt || undefined,
  });
  await loader.reload();

  const { session } = await createAgentSession({
    sessionManager: SessionManager.create(cwd, sessionDir),
    resourceLoader: loader,
    modelRuntime,
  });

  return session;
}
```

**优点**：
- 兼顾性能和灵活性
- 共享资源易于管理和部署
- 用户配置支持动态调整

**缺点**：
- 复杂度中等
- 需要同时管理文件和数据库

**适用场景**：大多数企业级应用

---

### 5.4 方案对比

| 方案 | 复杂度 | 分布式 | 持久化 | 查询能力 | 适用场景 |
|------|--------|--------|--------|----------|----------|
| 本地文件 | 最低 | ❌ | ✅ 自动 | 弱 | 单机、快速验证 |
| 云端数据库 | 高 | ✅ | ✅ 自定义 | 强 | 分布式、企业级 |
| 混合模式 | 中 | ✅ | ✅ 混合 | 中 | 大多数场景 |

---

## 六、完整实现示例：基于本地文件系统的多用户服务

**目录结构**：

```
/data/homes/
├── u_a1b2c3/                      # Alice
│   ├── .pi/agent/
│   │   ├── sessions/
│   │   ├── skills/
│   │   ├── extensions/
│   │   ├── prompts/
│   │   ├── AGENTS.md
│   │   ├── models.json
│   │   ├── models-store.json
│   │   ├── settings.json
│   │   └── auth.json
│   └── workspace/
└── u_d4e5f6/                      # Bob
    ├── .pi/agent/
    └── workspace/
```

**完整代码**：

```typescript
import express from 'express';
import {
  createAgentSession,
  SessionManager,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const app = express();
app.use(express.json());

// 用户会话缓存
const sessionCache = new Map<string, AgentSession>();

// 获取或创建用户会话
async function getUserSession(userId: string, projectPath: string) {
  const cacheKey = `${userId}:${projectPath}`;

  if (sessionCache.has(cacheKey)) {
    return sessionCache.get(cacheKey);
  }

  // 用户家目录
  const userHome = `/data/homes/${userId}`;
  const agentDir = `${userHome}/.pi/agent`;

  // 工作目录
  const cwd = projectPath.startsWith('/')
    ? projectPath
    : `${userHome}/${projectPath}`;

  // 1. 会话管理器
  const sessionManager = SessionManager.create(cwd, `${agentDir}/sessions`);

  // 2. 设置管理器
  const settingsManager = SettingsManager.create(cwd, agentDir);

  // 3. 模型运行时（认证 + 模型配置）
  const modelRuntime = await ModelRuntime.create({
    authPath: `${agentDir}/auth.json`,
    modelsPath: `${agentDir}/models.json`,
    modelsStorePath: `${agentDir}/models-store.json`,
    refreshOnCreate: false,
  });

  // 4. 资源加载器
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
  });
  await loader.reload();

  // 5. 创建会话
  const { session } = await createAgentSession({
    sessionManager,
    resourceLoader: loader,
    settingsManager,
    modelRuntime,
  });

  // 缓存
  sessionCache.set(cacheKey, session);

  return session;
}

// API: 对话
app.post('/chat', async (req, res) => {
  const { userId, project, message } = req.body;

  try {
    const session = await getUserSession(userId, project || '.');

    // 流式响应
    res.setHeader('Content-Type', 'text/event-stream');

    session.subscribe((event) => {
      if (event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta") {
        res.write(`data: ${JSON.stringify({ delta: event.assistantMessageEvent.delta })}\n\n`);
      }
      if (event.type === "agent_end") {
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        res.end();
      }
    });

    await session.prompt(message);

  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

// API: 获取用户会话列表
app.get('/sessions/:userId', async (req, res) => {
  const { userId } = req.params;
  const sessionDir = `/data/homes/${userId}/.pi/agent/sessions`;

  try {
    const sessions = await SessionManager.list('.', sessionDir);
    res.json(sessions);
  } catch {
    res.json([]);
  }
});

app.listen(3000, () => {
  console.log('Server running on port 3000');
});
```

---

## 七、核心设计原则

### 7.1 为什么这些方案都可行？

根本原因在于 pi 的设计：

**1. 组件实例化**

| 组件 | 职责 | 实例化方式 |
|------|------|-----------|
| SessionManager | 会话存储 | 创建 AgentSession 时指定 |
| ResourceLoader | 资源加载 | 创建 AgentSession 时指定 |
| ModelRuntime | 模型 + 认证 | 创建 AgentSession 时指定 |
| SettingsManager | 用户偏好 | 创建 AgentSession 时指定 |

所有关键组件都是**实例级组件**，不是全局单例，可以按用户动态创建。

**2. 参数化配置**

```typescript
// 存储位置是参数，不是全局配置
SessionManager.create(cwd, sessionDir)

// 资源路径是参数，可以动态指定
new DefaultResourceLoader({ cwd, agentDir, ... })

// 模型配置、认证存储、目录缓存路径都是参数
await ModelRuntime.create({ authPath, modelsPath, modelsStorePath })
```

**3. 可扩展设计**

- ResourceLoader 支持完整的 override 机制（skills/prompts/themes/AGENTS.md/系统提示词）
- 认证支持注入任意 pi-ai `CredentialStore`（内存、数据库、链式兜底均可）
- API Key 支持运行时注入（`setRuntimeApiKey`，不落盘）

### 7.2 关键认知

**pi 是底层能力提供方**，提供：
- LLM 调用（ModelRuntime 统一模型与认证）
- 工具执行
- 会话存储
- 资源加载

**你的服务层负责**：
- 用户认证与授权
- API 暴露
- 用户空间管理
- 隔离配置

**两者通过 SDK 集成**，在创建 AgentSession 时指定所有隔离组件。

### 7.3 选择建议

| 场景 | 会话存储 | 资源存储 | 认证存储 | 理由 |
|------|----------|----------|----------|------|
| 快速验证 | 文件系统 | 文件系统 | 文件 | 最简单 |
| 单机生产 | 文件系统 | 文件系统 | 文件 | 稳定可靠 |
| 分布式 | 数据库 | 数据库 | 数据库 | 支持分布式 |
| 企业级 | 混合 | 混合 | 加密数据库 | 安全合规 |

### 7.4 演进路径

```
阶段一：快速验证
  ↓ 本地文件系统隔离（会话 + 资源 + 模型运行时）

阶段二：单机生产
  ↓ 完善用户管理 API
  ↓ 添加会话列表、搜索等功能

阶段三：分布式部署
  ↓ 会话：数据库存储
  ↓ 资源：数据库 + 共享文件
  ↓ 认证：加密数据库存储

阶段四：企业级
  ↓ 添加审计日志
  ↓ 添加权限管理
  ↓ 添加监控告警
```

---

## 附录：API 快速参考

### SessionManager

```typescript
// 创建新会话
SessionManager.create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager

// 打开指定会话文件
SessionManager.open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager

// 内存存储（不持久化）
SessionManager.inMemory(cwd?: string, options?: NewSessionOptions): SessionManager

// 继续最近会话
SessionManager.continueRecent(cwd: string, sessionDir?: string): SessionManager

// 从文件 fork
SessionManager.forkFrom(sourcePath: string, targetCwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager

// 列出会话
SessionManager.list(cwd: string, sessionDir?: string, onProgress?): Promise<SessionInfo[]>
SessionManager.listAll(sessionDir?, onProgress?): Promise<SessionInfo[]>
```

### DefaultResourceLoader

```typescript
new DefaultResourceLoader({
  cwd: string,                              // 工作目录（必填）
  agentDir: string,                         // 资源目录（必填）
  settingsManager?: SettingsManager,        // 设置管理器
  eventBus?: EventBus,                      // 事件总线
  additionalExtensionPaths?: string[],      // 额外扩展路径
  additionalSkillPaths?: string[],          // 额外技能路径
  additionalPromptTemplatePaths?: string[], // 额外提示模板路径
  additionalThemePaths?: string[],          // 额外主题路径
  extensionFactories?: InlineExtension[],   // 内联扩展
  noExtensions?: boolean,                   // 禁用扩展
  noSkills?: boolean,                       // 禁用技能
  noPromptTemplates?: boolean,              // 禁用提示模板
  noThemes?: boolean,                       // 禁用主题
  noContextFiles?: boolean,                 // 禁用上下文文件
  systemPrompt?: string,                    // 系统提示词
  appendSystemPrompt?: string[],            // 追加系统提示词
  extensionsOverride?: (base) => {...},     // 扩展覆盖
  skillsOverride?: (base) => {...},         // 技能覆盖
  promptsOverride?: (base) => {...},        // 提示词覆盖
  themesOverride?: (base) => {...},         // 主题覆盖
  agentsFilesOverride?: (base) => {...},    // 上下文文件覆盖
  systemPromptOverride?: (base) => {...},   // 系统提示词覆盖
  appendSystemPromptOverride?: (base) => {...}, // 追加系统提示词覆盖
})
```

### ModelRuntime

```typescript
// 创建（异步）
await ModelRuntime.create({
  credentials?: CredentialStore,   // 凭证存储；缺省使用 authPath 指向的文件
  authPath?: string,               // auth.json 路径
  modelsPath?: string | null,      // models.json 路径；null 表示不加载
  modelsStore?: ModelsStore,       // 自定义模型目录持久化
  modelsStorePath?: string,        // models-store.json 路径
  allowModelNetwork?: boolean,     // 创建时允许网络刷新（默认 false）
  modelRefreshTimeoutMs?: number,  // 创建时网络刷新超时
  refreshOnCreate?: boolean,       // 跳过初始目录与可用性刷新
  signal?: AbortSignal,            // 取消初始恢复/刷新
})

// 模型查询
modelRuntime.getProviders(): readonly Provider[]
modelRuntime.getProvider(providerId: string): Provider | undefined
modelRuntime.getModels(providerId?: string): readonly Model[]
modelRuntime.getModel(providerId: string, modelId: string): Model | undefined
modelRuntime.getAvailable(): Promise<Model[]>          // 有有效认证的模型
modelRuntime.checkAuth(providerId: string): Promise<AuthCheck | undefined>

// 认证
modelRuntime.setRuntimeApiKey(providerId: string, apiKey: string): Promise<void>       // 不持久化
modelRuntime.removeRuntimeApiKey(providerId: string): Promise<void>

// 目录刷新
modelRuntime.refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>
```

**认证解析优先级**：
1. Runtime override（`setRuntimeApiKey`）
2. `auth.json` 存储凭证
3. 环境变量（`ANTHROPIC_API_KEY` 等）
4. Fallback resolver（models.json 自定义 provider 的 key）

### SettingsManager

```typescript
// 创建
SettingsManager.create(cwd: string, agentDir?: string, options?): SettingsManager
SettingsManager.inMemory(settings?: Partial<Settings>, options?): SettingsManager
SettingsManager.fromStorage(storage: SettingsStorage, options?): SettingsManager

// 读写默认模型
settingsManager.getDefaultProvider(): string | undefined
settingsManager.getDefaultModel(): string | undefined
settingsManager.setDefaultProvider(provider: string): void
settingsManager.setDefaultModel(modelId: string): void
settingsManager.setDefaultModelAndProvider(provider: string, modelId: string): void

// 应用覆盖（内存中叠加，不落盘）
settingsManager.applyOverrides(overrides: Partial<Settings>): void

// 持久化
settingsManager.flush(): Promise<void>

// 其他常用设置（Settings 接口节选）
// defaultProvider / defaultModel / defaultThinkingLevel
// packages / extensions / skills / prompts / themes
// enabledModels / defaultTools / compaction / retry ...
```

### createAgentSession

```typescript
const { session } = await createAgentSession({
  cwd?: string,                              // 工作目录（默认 process.cwd()）
  agentDir?: string,                         // 配置目录（默认 ~/.pi/agent）
  model?: Model,                             // 模型（默认从 settings 或首个可用模型）
  thinkingLevel?: ThinkingLevel,             // 思考级别
  scopedModels?: Array<{ model: Model, thinkingLevel?: ThinkingLevel }>,  // 模型循环列表
  noTools?: "all" | "builtin",               // 默认工具抑制模式
  tools?: string[],                          // 工具白名单
  excludeTools?: string[],                   // 工具黑名单
  customTools?: ToolDefinition[],            // 自定义工具
  resourceLoader?: ResourceLoader,           // 资源加载器
  sessionManager?: SessionManager,           // 会话管理器
  modelRuntime?: ModelRuntime,               // 模型运行时（认证 + 模型配置）
  settingsManager?: SettingsManager,         // 设置管理器
});
```

**注意**：传入自定义 `resourceLoader` 时，`cwd`/`agentDir` 不再控制资源发现。
