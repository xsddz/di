# 安全边界与专项

本文集中说明 DI 当前有效的安全边界、信任假设、明确禁用的能力，以及公开或规模化部署前需要单独完成的安全专项。功能是否已经接入以[功能矩阵](./feature-status.md)为准，稳定输入与交互约束以[协议目录](./protocols/README.md)为准。

安全能力不能用命令黑名单、提示词约束或普通 cwd 设置代替。未满足前置条件的高风险能力必须保持禁用。

## 一、当前威胁模型

DI 当前面向单个受信部署环境中的多用户服务，重点防止：

- 一个用户读取或修改另一个用户的数据；
- Agent 文件工具读取认证、模型配置或系统文件；
- 渠道消息把私聊上下文带入群聊或其他话题；
- API Key 进入普通消息、日志、Agent prompt 或 session；
- 未确认的文件、Provider 配置或会话被外发或写入；
- 渠道伪造确认、重放卡片动作或绕过附件限制；
- 用户通过创建大量 Scope 绕过用户级请求上限。

当前不宣称能够安全运行任意不可信 Node.js Extension、npm/git Package 或 shell 命令，也不宣称已经满足公开互联网、多实例或强对抗环境要求。

## 二、已实施的边界

### 2.1 身份、用户与会话

- 渠道身份先映射为内部 user ID，文件路径不使用平台 open_id；
- 每用户独立 home、`.pi/agent`、workspace、配置和凭据；
- direct/group/thread 按 `user + ConversationScope` 隔离 session、runtime、队列和普通用户 `/abort`；
- Scope 文件目录使用哈希，不直接暴露 chat/thread ID；
- 管理员 runtime 输出只展示 Scope 哈希键；
- 用户禁用发生在创建家目录或 Agent runtime 之前。

Conversation Scope 细节见[会话范围说明](./concepts/conversation-scope.md)。

### 2.2 文件与附件

- Agent `read/edit/write` 只允许访问当前用户 `workspace/`；
- 阻止绝对路径、`..`、已有目标和新目标祖先的符号链接逃逸；
- Agent 不能访问同一 home 下的 `auth.json`、`models.json`、`settings.json`；
- 入站附件在 Adapter 和 Core 双重验证数量、大小、总量、base64、MIME 和图片魔数；
- 生成文件不会自动外发；`deliver_file` 只生成用户绑定、短时、单次、摘要校验的确认提案；
- `/import` 只读取 workspace 中的 JSONL，并要求明确确认。

### 2.3 认证与 Provider

- Secret Input 是独立请求级控制面，不转换成普通消息、interaction value、slash command 或 session 内容；
- API Key 输入关闭回显，不出现在普通 stdout/JSON 和常规日志；
- Provider 草稿绑定用户、可取消、会过期，并在确认后原子写入或回滚；
-自动发现只允许公网 HTTPS，拒绝私网、本地、保留地址和重定向；
-用户 logout 只能删除用户凭据，不能删除全局兜底凭据；
-不向普通用户直接暴露 pi 的任意 `headers`、`apiKey`、`samplingParams` 等原始配置字段。

### 2.4 渠道交互

- Card action 使用稳定 action/value schema，不伪造 slash-command 消息；
-确认 token 绑定用户和原始请求，防止跨用户消费与重放；
-飞书卡片 callback 通过 message ID 恢复原 Conversation Scope；映射丢失时操作过期，不降级到私聊；
-不支持交互的渠道不会自动确认副作用；
-未知 slash command 在进入 Agent/model context 前被拒绝。

## 三、明确禁用的高风险能力

### 3.1 Agent shell

当前禁用：

- `bash`；
- `powershell`；
- `!command` 和 `!!command` shell 直通。

原因：cwd 只能指定初始目录，无法阻止绝对路径、子进程、网络、环境变量、设备、socket 或其他宿主资源访问；命令黑名单也无法完整覆盖 shell 语法和可执行文件组合。

只有具备下列真实边界后才能重新评估：

-每用户独立低权限进程、容器或 microVM；
-受限文件系统挂载；
- CPU、内存、进程数、输出量和执行时间限制；
-网络出口策略；
-环境变量和凭据最小化；
-禁止宿主 socket、设备和其他用户进程访问；
-可靠清理、审计和异常终止。

### 3.2 不可信 Extension 与 Package

当前只允许管理员预装或用户目录中被视为受信任的 Extension/资源。Node.js Extension 和 npm/git Package 可以执行任意进程内代码，文件工具的 workspace 边界不能约束它们。

在建立代码来源、签名/审核、权限模型和独立执行沙箱前，不开放普通用户任意 install/update/remove。Package 管理不是简单增加几个命令，而是独立供应链与执行安全项目。

### 3.3 任意 Provider 高级字段

`headers`、命令插值、`apiKey`、`samplingParams`、`compat` 和 `modelOverrides` 不能整体透传给普通用户。若产品决定支持，必须逐字段设计 allowlist、秘密输入方式、日志脱敏、网络边界和回滚语义。

## 四、独立安全专项

以下专项不与普通命令功能混合实施，每项应有单独威胁模型、验收标准和测试：

1. **Shell 执行沙箱**：进程/容器隔离、资源和网络策略；
2. **Extension/Package 沙箱**：供应链、代码权限、安装和执行隔离；
3. **公开服务防护**：时间窗口限流、token/费用和磁盘配额、滥用检测；
4. **数据生命周期**：session/inbox/proposal 清理、归档、删除、备份和恢复；
5. **可观测与审计**：结构化日志、Trace、指标、健康检查和安全审计日志；
6. **多实例一致性**：数据库、分布式锁、队列、proposal/card 状态和 credential 协调；
7. **网络与秘密管理**：Secret Store、轮换、最小权限、出站 allowlist 和代理策略。

这些专项在当前单 daemon、受信部署的 CLI + 飞书形态下不全部属于核心阻断项；进入公开互联网、允许任意代码执行或多实例部署前，应转为上线前置条件。

## 五、评审规则

新增能力涉及以下任一行为时，必须进行安全专项评审，而不是只做功能评审：

-启动进程或执行代码；
-访问 workspace 之外的文件；
-向外部网络发送用户内容；
-处理、保存或展示秘密；
-安装第三方代码；
-跨用户、跨 Scope 或跨渠道共享数据；
-绕过确认、限额或生命周期清理；
-把内存控制状态扩展到多实例。

评审必须明确：资产、攻击者能力、信任边界、失败模式、默认拒绝行为、日志脱敏、回滚和自动化验证。没有真实安全边界时，正确实现是保持能力禁用。
