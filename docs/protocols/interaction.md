# 结构化交互协议

本文定义 Core 发出的交互意图和渠道回传 action。交互协议独立于飞书卡片、Slack Block Kit 或 Web UI；渠道只负责控件呈现和标准化回传，不执行业务。

代码边界：

- 出站：`OutgoingMessage.interaction`
- 入站：`IncomingInteraction`
- Core 分发：`CoreService.handleInteraction()`（`PiService` 继承）
- 渠道侧实现映射：[飞书渠道实现](../implementations/channel-feishu.md)、[CLI 渠道实现](../implementations/channel-cli.md)

## 一、通用结构

```ts
interface IncomingInteraction {
  type: "interaction";
  platform: string;
  channelInstanceId: string;
  platformUserId: string;
  displayName?: string;
  conversationScope?: ConversationScope;
  action: string;
  value: string;
}
```

```ts
type MessageInteraction =
  | PickerInteraction
  | MultiPickerInteraction
  | ConfirmationInteraction
  | ActionsInteraction
  | TogglesInteraction
  | ItemListInteraction;

interface ActionConfirm {
  title: string;
  text: string;
}

interface ActionButton {
  label: string;
  action: string;
  value: string;
  style?: "primary" | "default" | "danger";
  /** 可选原生二次确认框（用于行内删除、退出等副作用操作）。 */
  confirm?: ActionConfirm;
  disabled?: boolean;
  disabledReason?: string;
}

interface PickerInteraction {
  type: "picker";
  action: string;
  placeholder: string;
  options: Array<{ label: string; value: string }>;
  selectedValue?: string;
  /** 可选底部操作按钮（如设为默认、摘要确认），与 options 语义解耦。 */
  actions?: ActionButton[];
  disabled?: boolean;
  disabledReason?: string;
}

interface MultiPickerInteraction {
  type: "multi_picker";
  action: string;
  placeholder: string;
  options: Array<{ label: string; value: string }>;
  selectedValues: string[];
  submitLabel: string;
  actions?: ActionButton[];
  disabled?: boolean;
  disabledReason?: string;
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
  disabled?: boolean;
  disabledReason?: string;
}

interface ActionsInteraction {
  type: "actions";
  buttons: ActionButton[];
}

interface ToggleOption {
  label: string;
  checked: boolean;
  action: string;
  checkedValue: string;
  uncheckedValue: string;
  disabled?: boolean;
  disabledReason?: string;
}

interface TogglesInteraction {
  type: "toggles";
  items: ToggleOption[];
}

interface ItemListEntry {
  title: string;
  subtitle?: string;
  badge?: string;
  actions?: ActionButton[];
}

interface ItemListInteraction {
  type: "item_list";
  items: ItemListEntry[];
  addPicker?: Omit<PickerInteraction, "type" | "actions">;
}
```

## 二、协议规则

1. 渠道必须原样回传 Core 定义的 `action` 和所选 `value`，不得拼接 slash-command 文本。
2. action 的业务含义只在 Core 实现；Adapter 不读取用户文件、不选择模型、不删除凭据。
3. `IncomingInteraction` 只包含可序列化数据，不携带 SDK client、回调或服务器路径。
4. picker 只用于真实选择；删除、外发等副作用使用 confirmation 或显式文本确认。
5. token 类 value 必须随机、用户绑定、有时效、单次使用，并在消费时重新授权。
6. 渠道不支持交互时必须展示 `fallbackText`；不得自动确认。
7. action 未在协议表中注册时必须拒绝，不得交给模型猜测。
8. 同一 action 的 value schema 变更属于协议变更；新增可选 action 通常向后兼容。

## 三、稳定 action

### 3.1 模型与思考

| action | value | 副作用 | 说明 |
|--------|-------|--------|------|
| `model.picker` | `"open"` | 无 | 重新展开 `/model` 选择卡片 |
| `model.select` | `provider/modelId` | 当前 session | 切换当前模型，不保存默认值；附带快捷设为默认按钮 |
| `model.select.default` | `provider/modelId` | 持久化设置 | 切换并保存默认模型 |
| `thinking.picker` | `"open"` | 无 | 重新展开 `/thinking` 选择卡片 |
| `thinking.select` | backend 支持的 level | 当前 session | 切换当前思考等级；附带快捷设为默认按钮 |
| `thinking.select.default` | backend 支持的 level | 持久化设置 | 切换并保存个人默认思考等级 |
| `models.scope.save` | JSON 字符串数组（`provider/modelId[]`） | runtime + 持久化设置 | 通过原生多选一次性保存常用模型集合并返回锁定快照 |
| `models.scope.toggle` | `provider/modelId`、`__page__:N`、`__save__`、`__reset_save__` | runtime / 持久化设置 | 单项切换、翻页、保存或恢复全部模型作用域 |

### 3.2 Session 与快捷控制台

| action | value | 副作用 | 说明 |
|--------|-------|--------|------|
| `chat.abort` | `"abort"` | 中止生成/命令 | 中止当前运行中任务并清理等待队列；流式任务活跃时返回 `suppressUpdate: true` 由原流式卡片保留半成品并收敛 |
| `command.help` | `"open"` | 无 | 打开 `/help` 命令列表与快捷入口卡片 |
| `session.info` | `"open"` | 无 | 打开 `/session` 当前会话统计与模型概况 |
| `session.resume.picker` | `"open"` | 无 | 打开 `/resume` 历史会话选择器 |
| `session.select` | 完整 session ID | 替换活动 session | 恢复历史会话 |
| `session.fork` | 用户消息 entry ID | 创建 session | 从指定消息前分叉 |
| `session.tree` | session entry ID | 无，进入下一步 | 选择树节点 |
| `session.tree.confirm` | `<entryId>|no-summary` 或 `<entryId>|summarize` | 导航/可选模型调用 | 切换树节点并决定是否摘要 |
| `session.import.select` | 工作区相对路径（`.jsonl`） | 无，进入确认 | 从无参 `/import` 列表中选择工作区会话文件 |
| `session.import.confirm` | 一次性 import token | 替换活动 session | 确认导入工作区 `.jsonl` 会话文件 |
| `session.import.cancel` | 一次性 import token | 失效 token | 取消导入会话 |

### 3.3 设置

| action | value | 副作用 | 说明 |
|--------|-------|--------|------|
| `settings.open` | `"open"` | 无 | 打开 `/settings` 个人设置卡片 |
| `settings.toggle` | `<safe-setting>|on` 或 `off` | 持久化设置 | 修改安全白名单中的 backend 设置 |

### 3.4 认证

| action | value | 副作用 | 说明 |
|--------|-------|--------|------|
| `provider.auth.picker` | `"open"` | 无 | 从 `/provider` 列表快捷打开供应商认证选择卡片 |
| `provider.logout.picker` | `"open"` | 无 | 从 `/provider` 列表快捷打开退出登录选择卡片 |
| `provider.auth.select` | provider ID | 认证流程 | 统一供应商入口（行内登录按钮或底部接入下拉）中选择要认证的供应商，调用 backend login |
| `provider.logout.inline` | provider ID | 删除用户凭据 | 行内退出按钮（自带原生 confirm）触发退出并原地刷新 `/provider` 列表 |
| `provider.logout.select` | provider ID | 无，进入确认 | 选择当前用户已保存凭据 |
| `provider.logout.confirm` | provider ID | 删除用户凭据 | 调用 backend logout |
| `provider.logout.cancel` | provider ID | 无 | 取消退出登录 |

认证 action 不承载 API Key、secret、普通认证文本或 manual code。API Key 使用 `requestSecret()`；选择、普通文本和 manual code 使用 `requestInput()`。二者都属于[认证输入控制面](./secret-input.md)，不生成 `IncomingInteraction`。

### 3.5 供应商与模型配置

| action | value | 副作用 | 说明 |
|--------|-------|--------|------|
| `provider.protocol` | `<token>|<protocol-alias>` | 更新临时草案 | 自定义端点无法判断时选择兼容协议 |
| `provider.save` | 一次性 proposal token | 写用户 models 配置 | 确认保存供应商定义 |
| `provider.cancel` | 一次性 proposal token | 失效草案 | 取消保存 |
| `provider.remove.inline` | provider ID | 删除用户 models 配置 | 行内删除按钮（自带原生 confirm）删除自定义供应商并原地刷新 `/provider` 列表 |
| `provider.remove.confirm` | provider ID | 删除用户 models 配置 | 确认删除用户自定义供应商 |
| `provider.remove.cancel` | provider ID | 无 | 取消删除供应商 |
| `provider.reset.inline` | provider ID | 删除用户级覆盖 | 行内重置按钮（自带原生 confirm）恢复内置默认并原地刷新 `/provider` 列表 |
| `provider.reset.confirm` | provider ID | 删除用户级覆盖 | 确认重置内置供应商用户覆盖 |
| `provider.reset.cancel` | provider ID | 无 | 取消重置供应商 |

底层 `api` 枚举不应直接出现在普通用户输入流程；value 使用 Core 定义的稳定别名。

### 3.6 文件发送

| action | value | 副作用 | 说明 |
|--------|-------|--------|------|
| `file.delivery.confirm` | 一次性文件 proposal token | 文件外发 | 重新校验用户、路径、大小和 SHA-256 后发送 |
| `file.delivery.cancel` | 一次性文件 proposal token | 失效 proposal | 取消发送 |

文件确认 token 不得包含服务器绝对路径或平台资源 key。

## 四、幂等与重放

| 类型 | 重复回调行为 |
|------|--------------|
| 纯选择（模型、思考、设置） | 可以安全重复，但结果以当前状态为准 |
| session 替换/导航 | 重复操作应返回“已位于目标”或等价稳定结果 |
| token 确认 | 只允许成功一次；再次使用返回已消费/不存在/过期 |
| token 取消 | 可以重复取消，但不得在取消后重新确认 |
| logout | 删除后再次确认返回没有用户存储凭据 |

Adapter 可以做事件去重，但 Core 仍是最终重放防线。

## 五、权限与绑定

- Core 必须使用回调操作人的平台身份重新解析内部用户。
- 群聊卡片不能因为消息可见就允许其他成员消费原用户 token。
- proposal/token 必须绑定内部 `userId`；需要时同时绑定 session 或资源摘要。
- 管理员 action 必须再次检查管理员身份，不能依赖卡片只发给管理员。

## 六、文本降级

文本渠道的等价命令由 `fallbackText` 明确给出，例如：

```text
/model provider/model --default
/provider logout provider --confirm
/provider save <token>
```

降级规则：

- 不支持 picker：展示编号和完整命令；
- 不支持 confirmation：要求用户显式发送确认命令；
- 不支持文件发送确认：只能解释限制，不得自动发送；
- token 不应写入 Agent prompt，但可以作为 Core 本地命令参数处理。

## 七、新增 action 流程

1. 在 Core 定义 action、value schema、副作用和权限；
2. 更新 `CoreService.handleInteraction()`；
3. 为 token action 实现生命周期和重放测试；
4. 更新本协议；
5. 更新渠道允许列表和文本降级；
6. 增加至少一个富交互渠道和一个文本渠道的符合性测试。

## 八、版本演进

- 新增 action：向后兼容，旧渠道通过 `fallbackText` 降级；
- 删除/改名 action：破坏性变更，需要协议版本升级；
- value 格式增加可选后缀：接收方必须容忍未知可选字段时才兼容；
- value 从字符串改为对象：属于破坏性变更，需新 action 或协议版本。
