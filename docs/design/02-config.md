# Pi 多用户服务系列（二）：配置管理

本文档说明多用户场景下的配置管理方案，适用于飞书、Slack、Discord 等平台集成。适用于 pi 0.84+。本系列的总体设计与决策记录见[总体设计](../overview.md)。
> **文档定位：设计背景。** 本文保留早期方案与推导，不作为当前代码或稳定协议的真源。当前事实见[平台总览](../overview.md)和[功能状态](../feature-status.md)，稳定契约见[协议索引](../protocols/README.md)。


---

## 一、问题背景

### 1.1 单用户 vs 多用户

| 场景 | 配置方式 | 问题 |
|------|----------|------|
| 单用户本地 | 手动编辑 `~/.pi/agent/models.json` | ✅ 可接受 |
| 多用户服务 | 手动编辑每个用户的配置文件 | ❌ 无法规模化 |

### 1.2 核心挑战

| 挑战 | 说明 |
|------|------|
| **首次使用** | 用户如何获得初始配置？ |
| **模型切换** | 用户如何切换模型？配置如何持久化？ |
| **全局更新** | 管理员新增/下线模型，如何影响现有用户？ |
| **用户自定义** | 用户如何添加自己的 provider / API Key？ |

---

## 二、配置文件职责

### 2.1 pi 配置文件说明

| 配置文件 | 职责 | 修改方式 |
|----------|------|----------|
| `models.json` | 定义可用模型列表（provider、baseUrl、models） | 手动编辑或程序修改 |
| `models-store.json` | 远程模型目录缓存（自动生成） | 程序自动维护 |
| `settings.json` | 用户偏好设置，包含 `defaultModel` | `/model` 指令自动修改 |
| `auth.json` | API Key、OAuth 令牌 | 手动编辑或程序修改 |

### 2.2 关键认知

**`/model` 指令修改的是 `settings.json`，不是 `models.json`**

```
models.json    → 定义"有哪些模型可选"
settings.json  → 记录"用户选择了哪个模型"
```

### 2.3 模型与认证的统一入口

模型配置和认证统一由 **`ModelRuntime`** 管理。创建时通过参数指定各文件位置：

```typescript
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create({
  authPath: `${agentDir}/auth.json`,         // 认证存储
  modelsPath: `${agentDir}/models.json`,     // 自定义模型配置
  modelsStorePath: `${agentDir}/models-store.json`,  // 目录缓存（按用户隔离）
  refreshOnCreate: false,                    // 服务端建议关闭创建时网络刷新
});
```

---

## 三、配置管理方案

### 3.1 方案选型

| 方案 | 说明 | 优点 | 缺点 |
|------|------|------|------|
| **A. 用户独立配置** | 每用户完整的 `models.json` | 完全独立 | 配置会过期，需同步 |
| **B. 全局共享 + 用户覆盖** | 全局为基础，用户追加 | 自动同步，用户配置轻量 | 需实现合并逻辑 |

**推荐方案 B**。

### 3.2 方案 B 架构

```
┌─────────────────────────────────────────────────────────────┐
│                        配置加载流程                          │
│                                                             │
│   全局 models.json                                           │
│   /data/config/models.json                                  │
│   （管理员维护，所有用户共享）                                 │
│                    │                                        │
│                    ▼ 基础                                    │
│   ┌────────────────────────────────────┐                   │
│   │ providers:                         │                   │
│   │   anthropic: { ... }               │                   │
│   │   openai: { ... }                  │                   │
│   │   kiro-gateway: { ... }            │                   │
│   └────────────────────────────────────┘                   │
│                    │                                        │
│                    ▼ 合并（服务层完成）                       │
│                                                             │
│   用户 models.json（可选）                                   │
│   /data/homes/{userId}/.pi/agent/models.json                │
│   （用户自定义 provider，覆盖同名）                           │
│                    │                                        │
│                    ▼                                        │
│   ┌────────────────────────────────────┐                   │
│   │ providers:                         │                   │
│   │   my-openai: { ... }  ← 用户添加    │                   │
│   └────────────────────────────────────┘                   │
│                    │                                        │
│                    ▼ 写入合并结果                             │
│                                                             │
│   ModelRuntime.create({ modelsPath: 合并后的文件 })           │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### 3.3 目录结构

```
/data/
├── config/                              # 全局配置（管理员维护）
│   ├── models.json                      # 全局模型池（所有用户共享）
│   └── auth.json                        # 全局 API Key（共享额度）
│
└── homes/                               # 用户目录
    ├── u_a1b2c3/
    │   └── .pi/agent/
    │       ├── models.json              # 用户自定义 provider（可选，通常很小）
    │       ├── models-store.json        # 目录缓存（自动生成，按用户隔离）
    │       ├── settings.json            # 用户偏好（含 defaultModel）
    │       └── auth.json                # 用户 API Key（个人额度，优先使用）
    │
    └── u_d4e5f6/
        └── .pi/agent/
            ├── settings.json            # 用户偏好
            └── auth.json                # 空（使用全局 API Key）
            # 无 models.json，完全使用全局配置
```

**API Key 优先级**：

| 场景 | API Key 来源 |
|------|-------------|
| 用户有 `auth.json` 且配置了 provider 的 key | 使用用户 API Key（个人额度） |
| 用户 `auth.json` 为空或无该 provider | 使用全局 `auth.json`（共享额度） |
| 两者都没有 | 报错或使用环境变量 |

---

## 四、配置文件职责划分

| 配置文件 | 位置 | 职责 | 维护者 | 说明 |
|----------|------|------|--------|------|
| **全局 models.json** | `/data/config/` | 基础模型池 | 管理员 | 所有可用 provider，用户无需配置 |
| **用户 models.json** | 用户目录 | 用户自定义 provider | 用户（可选） | 只有自己添加的 provider，轻量 |
| **用户 settings.json** | 用户目录 | 用户偏好 | `/model` 指令 | `defaultModel` 等 |
| **全局 auth.json** | `/data/config/` | 共享 API Key | 管理员 | 统一额度，所有用户使用 |
| **用户 auth.json** | 用户目录 | 用户 API Key | 用户 | 个人额度，优先于全局 |

### 4.1 用户 models.json 的内容

**重要**：用户 `models.json` 只包含用户自定义的部分，不需要包含所有模型。

```json
// 用户 models.json 示例（只有自定义部分）
{
  "providers": {
    "my-openai": {
      "name": "My OpenAI Proxy",
      "baseUrl": "https://my-proxy.example.com",
      "api": "openai-completions",
      "models": [
        {
          "id": "gpt-4o",
          "name": "GPT-4o",
          "contextWindow": 128000,
          "maxTokens": 4096
        }
      ]
    }
  }
}
```

### 4.2 用户 settings.json 的内容

```json
{
  "defaultProvider": "kiro-gateway",
  "defaultModel": "claude-sonnet-4.5",
  "defaultThinkingLevel": "medium"
}
```

---

## 五、各场景流程

### 5.1 用户首次使用

```
用户首次发送消息
       │
       ▼
检查用户目录是否存在
       │
       ├── 存在 → 直接加载配置
       │
       └── 不存在 → 初始化
                        │
                        ▼
                   创建用户目录
                        │
                        ▼
                   创建 settings.json（空或默认值）
                        │
                        ▼
                   创建 auth.json（空）
                        │
                        ▼
                   不创建 models.json（使用全局）
                        │
                        ▼
                   加载配置，创建会话
```

### 5.2 用户切换模型

```
用户：切换到 claude-opus-4.5
       │
       ▼
modelRuntime.getModel(provider, modelId) 查找模型（全局 + 用户合并后）
       │
       ├── 找到 → await session.setModel(model)
       │           │
       │           ▼
       │         settingsManager.setDefaultModelAndProvider(...)
       │           │
       │           ▼
       │         await settingsManager.flush()   # 持久化到 settings.json
       │
       └── 找不到 → 提示"该模型不存在"
```

### 5.3 管理员更新全局模型

```
管理员：修改 /data/config/models.json
       │
       ├── 新增 provider/model
       │     │
       │     └── 所有用户立即可用（下次会话创建时）
       │
       └── 下线 provider/model
             │
             └── 所有用户立即不可选（下次会话创建时）
```

**关键优势**：全局更新自动生效，无需同步用户配置。

### 5.4 用户添加自己的 Provider

```
用户：我想用自己的 OpenAI Key
       │
       ▼
通过对话或界面配置
       │
       ▼
用户 auth.json 添加 API Key
       │
       ▼
用户 models.json 添加 provider 配置
       │
       ▼
新 provider 出现在用户可选列表中
```

---

## 六、合并策略

### 6.1 合并规则

```
全局 providers + 用户 providers（用户覆盖同名）
```

| 情况 | 处理方式 |
|------|----------|
| 全局有，用户无 | 使用全局配置 |
| 全局无，用户有 | 使用用户配置 |
| 全局和用户都有同名 provider | 用户配置覆盖全局 |

### 6.2 合并示例

```
全局 models.json:
  providers:
    anthropic: { baseUrl: "https://api.anthropic.com", ... }
    openai: { baseUrl: "https://api.openai.com", ... }
    kiro-gateway: { baseUrl: "http://localhost:8000", ... }

用户 models.json:
  providers:
    openai: { baseUrl: "https://my-proxy.com", ... }  # 覆盖全局
    my-custom: { ... }                                # 新增

合并结果:
  providers:
    anthropic: { baseUrl: "https://api.anthropic.com", ... }   # 全局
    openai: { baseUrl: "https://my-proxy.com", ... }           # 用户覆盖
    kiro-gateway: { baseUrl: "http://localhost:8000", ... }    # 全局
    my-custom: { ... }                                          # 用户新增
```

---

## 七、实现思路

### 7.1 加载配置的核心逻辑

```
1. 加载全局配置：models.json、auth.json
2. 加载用户配置：models.json（可选）、auth.json（可选）
3. 合并 models.json：全局为基础，用户覆盖同名 provider
4. 合并 auth：用户 API Key 优先于全局（链式 CredentialStore）
5. ModelRuntime.create() 加载合并结果，传入 createAgentSession
```

### 7.2 models.json 合并实现

`ModelRuntime.create({ modelsPath })` 只接受单一文件路径。全局 + 用户的合并需要在服务层完成后写入一个文件，再交给 ModelRuntime 加载：

```typescript
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

async function loadJson(path: string): Promise<any> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return {};
  }
}

async function createModelRuntime(userId: string): Promise<ModelRuntime> {
  const agentDir = `/data/homes/${userId}/.pi/agent`;
  await mkdir(agentDir, { recursive: true });

  // 1. 读取全局和用户配置
  const globalModels = await loadJson("/data/config/models.json");
  const userModels = await loadJson(`${agentDir}/models.json`);

  // 2. 合并（用户覆盖同名 provider）
  const merged = {
    ...globalModels,
    providers: {
      ...(globalModels.providers || {}),
      ...(userModels.providers || {}),
    },
  };

  // 3. 写入合并结果（用户目录下）
  const mergedPath = `${agentDir}/models.merged.json`;
  await writeFile(mergedPath, JSON.stringify(merged, null, 2));

  // 4. 创建 ModelRuntime
  return ModelRuntime.create({
    authPath: `${agentDir}/auth.json`,
    modelsPath: mergedPath,
    modelsStorePath: `${agentDir}/models-store.json`,
    refreshOnCreate: false,
  });
}
```

**优化建议**：
- 合并结果可按「全局文件 mtime + 用户文件 mtime」缓存，未变化时跳过重写
- 若管理员更新了全局配置，删除所有用户的合并缓存即可（惰性重新生成）

### 7.3 API Key 合并实现

「用户 API Key 优先，全局 API Key 兜底」通过自定义 pi-ai `CredentialStore` 实现——先查用户 `auth.json`，查不到再查全局 `auth.json`：

```typescript
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

function createUserCredentialStore(userId: string): CredentialStore {
  const userAuthPath = `/data/homes/${userId}/.pi/agent/auth.json`;
  const globalAuthPath = "/data/config/auth.json";

  return {
    // 读取：用户优先，全局兜底
    async read(providerId: string, options?: AuthOperationOptions) {
      return (
        readStoredCredential(providerId, userAuthPath) ??
        readStoredCredential(providerId, globalAuthPath)
      );
    },

    // 写入：只写用户文件（实现一个简单的 JSON 文件读写即可）
    async modify(providerId, fn) {
      // 读用户文件 → 应用 fn → 写回用户文件
      // 这里省略文件读写细节
      throw new Error("由服务层实现用户 auth.json 的读写");
    },

    async delete(providerId: string) {
      // 删除用户文件中该 provider 的凭证
    },

    // 列出凭证元数据（不暴露密钥值）
    async list(): Promise<readonly CredentialInfo[]> {
      return [];
    },
  };
}

async function createModelRuntime(userId: string) {
  return ModelRuntime.create({
    credentials: createUserCredentialStore(userId),  // 注入链式凭证存储
    modelsPath: `/data/homes/${userId}/.pi/agent/models.merged.json`,
    modelsStorePath: `/data/homes/${userId}/.pi/agent/models-store.json`,
    refreshOnCreate: false,
  });
}
```

**解析优先级**（由 ModelRuntime 自动处理）：

```
1. Runtime override（setRuntimeApiKey）   ← 临时注入，不持久化
2. CredentialStore.read()                  ← 上面的链式逻辑：用户 → 全局
3. 环境变量（ANTHROPIC_API_KEY 等）
4. Fallback resolver（models.json 自定义 provider 的 key）
```

### 7.4 用户切换模型的实现

```typescript
// 1. 查找模型
const model = modelRuntime.getModel(provider, modelId);
if (!model) throw new Error("模型不存在");

// 2. 设置当前模型
await session.setModel(model);

// 3. 持久化用户偏好
settingsManager.setDefaultModelAndProvider(provider, modelId);
await settingsManager.flush();
```

---

## 八、管理员操作

所有管理操作通过 **AdminService**（唯一实现）执行，入口均为薄壳：

| 入口 | 方式 |
|------|------|
| 终端命令 | CLI 直接调用 AdminService |
| 对话命令 | `/admin` 前缀消息 + 管理员身份鉴权（走渠道消息流） |
| 独立控制台 | 后续，挂 WebSocket API |

管理员标记存储在用户身份存储（`users.json` 的 `is_admin`）。管理命令不进入普通用户会话，避免误操作用户空间。

### 8.1 全局配置管理

**方式一：文件编辑**

```bash
vim /data/config/models.json
```

**方式二：管理命令（推荐）**

通过飞书/终端发送管理命令：

```
/admin model list
/admin model add <provider> <model-id>
/admin model remove <provider> <model-id>
/admin provider add <name> --base-url <url> --api-key <key>
```

### 8.2 用户配置管理

```
/admin user list                         # 用户列表
/admin user <userId> models              # 查看用户配置
/admin user <userId> reset               # 重置用户配置
/admin user merge <from> <to>            # 合并用户身份（跨渠道同一人）
```

---

## 九、配置热重载

全局配置更新后，无需重启服务：

| 策略 | 说明 | 适用场景 |
|------|------|----------|
| **惰性加载** | 每次创建会话时重新合并配置 | 推荐，最简单 |
| 文件监听 | 监听配置文件变化，主动失效合并缓存 | 需要实时生效 |
| 手动触发 | 管理员调用 reload 接口 | 可控性强 |

**运行中会话的模型更新**：已创建的会话使用创建时的 ModelRuntime。全局模型下线后，可通过 `session.setModel()` 将活跃会话切换到其他模型。

---

## 十、方案优势总结

| 方面 | 说明 |
|------|------|
| **首次使用** | 用户无需配置，自动使用全局模型池 |
| **模型切换** | 通过 `/model` 指令，修改 `settings.json` |
| **全局更新** | 自动对所有用户生效，无需同步 |
| **用户自定义** | 只需添加自己的 provider，配置轻量 |
| **配置隔离** | 用户 API Key 存储在自己的目录 |
| **运维简单** | 只需维护一份全局配置 |

---

## 十一、参考资源

- [架构方案](./01-architecture.md)
- [渠道集成](./03-platform.md)
- pi SDK 文档（随包发布）：`pi-coding-agent/docs/sdk.md`
