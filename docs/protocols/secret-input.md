# Secret Input 协议

本文定义认证场景的请求级输入控制面。秘密输入与非秘密的选择、普通文本、manual code 使用不同函数；二者都不属于普通消息或结构化 Interaction，只存在于单次请求的临时上下文中。

## 一、目标

```text
pi AuthInteraction.prompt(secret)
          │
          ▼
PlatformRequestContext.requestSecret()
          │
          ▼
渠道私密输入控件 / 可信 CLI / 一次性 HTTPS 页面
```

秘密不得经过：

- `IncomingMessage` 或 `IncomingInteraction.value`；
- slash-command 字符串；
- Agent prompt、session、Prompt Template 或 Extension command；
- 普通日志、错误回显、审计正文或持久化队列。

## 二、协议结构

```ts
interface SecretInputRequest {
  purpose: "api_key" | "auth_secret";
  providerId: string;
  title: string;
  message: string;
  placeholder?: string;
  maxLength?: number;
  timeoutMs?: number;
}

interface RequestInputRequest {
  type: "select" | "text" | "manual_code";
  purpose: "authentication";
  providerId: string;
  title: string;
  message: string;
  placeholder?: string;
  options?: Array<{ label: string; value: string; description?: string }>;
  maxLength?: number;
  timeoutMs?: number;
}

interface PlatformRequestContext {
  requestSecret?: (request: SecretInputRequest) => Promise<string>;
  requestInput?: (request: RequestInputRequest) => Promise<string>;
}
```

两个 request 对象的字段都必须是非敏感元数据。返回字符串只能直接交给当前认证 prompt；`requestInput` 的返回值虽然通常不是 API Key，也不得转换成 `IncomingMessage`、slash command 或持久化 interaction。

## 三、安全要求

1. 渠道必须明确声明 `capabilities.secretInput`。
2. 聊天渠道只允许在机器人单聊中收集秘密。
3. 每个待输入流程必须绑定渠道用户、输入类型和输入消息；其他用户或其他卡片不能提交。
4. 同一用户新的认证输入替换旧流程，旧 Promise 立即失败。
5. 流程最多十分钟，超时、取消、服务关闭后必须失效。
6. Adapter 不得记录 raw callback、form value 或返回字符串。
7. 用户输入不得放在 button value、URL、卡片初始 JSON 或 interaction token 中。
8. 最终 UI 只能显示成功、失败、取消或超时，不得回显输入。
9. Core 必须对认证异常脱敏，避免 provider 错误包含用户输入。
10. JavaScript 不能保证字符串内存物理擦除；实现必须尽快解除引用，且不得复制到长期对象。

## 四、飞书实现

飞书使用 Card 2.0：

- 根级 `form`；
- `input_type: "password"`；
- `required: true`；
- submit button 使用 `form_action_type: "submit"`；
- 取消按钮使用普通 callback；
- `update_multi: false`；
- 仅在 p2p 消息/回调上下文发起。

LarkChannel 1.73.0 的标准 `CardActionEvent` 未包含 `form_value`，因此 Adapter 开启 `includeRawEvent`，只在 `onCardAction()` 内提取 `raw.action.form_value.secret`。raw event 不传入 Core、不保存且不记录。

提交路径：

```text
password form_value.secret
→ PlatformRequestContext.requestSecret()

select option / text form / manual code form
→ PlatformRequestContext.requestInput()

→ pi AuthInteraction.prompt()
→ ModelRuntime.login()
```

飞书 Adapter 使用统一 pending auth-input 状态机，绑定 open_id 和卡片 message_id，并执行替换、超时、取消、单次消费和 shutdown 清理。

## 五、认证语义

- API Key provider 优先使用 pi `ModelRuntime.login(..., "api_key")`，DI 不自行写 `auth.json`。
- OAuth 流程中的 `secret` prompt 也可复用同一控制面。
- `select` 只有单一选项时可自动选择；多选项通过 `requestInput(type="select")`。
- `text` 和 `manual_code` 不自动视为 secret，通过普通文本认证表单续接，但仍不进入聊天历史。
- 不支持 `requestInput` 的渠道必须明确拒绝多步认证；不得等待下一条普通聊天消息补值。
- 不具备 Secret Input 能力的渠道必须提示使用可信 CLI 或一次性 HTTPS 页面，不能要求用户发送普通消息。

## 六、失败语义

建议稳定消息：

```text
auth.secret.unsupported
auth.secret.replaced
auth.secret.cancelled
auth.secret.timeout
auth.secret.invalid
provider.auth.failed
```

用户可见错误必须脱敏；日志只允许记录用户内部 ID、provider ID、错误分类和 request/trace ID。

## 七、符合性检查

- API Key 不出现在 `IncomingMessage`、命令字符串或 session JSONL；
- 非发起用户不能提交；
- 旧卡片不能消费新流程；
- 重复提交只成功一次；
- 取消、超时、替换和 shutdown 都 reject pending prompt；
- raw callback 和 provider 原始错误不写日志；
- pi login 成功后凭据只写当前用户 auth store；
- 不支持该能力的文本渠道不会自动确认或收集秘密。
