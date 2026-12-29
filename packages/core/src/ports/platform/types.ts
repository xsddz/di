/**
 * PlatformAdapter v1：核心与渠道之间的稳定协议。
 *
 * 核心只理解标准化文本、交互意图和结构化输出；渠道自行负责 SDK、事件、
 * 回复关联、卡片、回调、流式更新、媒体和降级策略。
 */

export interface ConversationScope {
  /** 渠道无关范围类型；direct/group/thread 供 Backend 决定 session 隔离。 */
  kind: "direct" | "group" | "thread";
  /** 渠道提供的稳定、不含秘密的 opaque ID。 */
  id: string;
}

/** 渠道无关的接入实例角色配置；用于不同机器人/接入点差异化默认模型、角色提示词、工具集和初始资源。 */
export interface ChannelInstanceProfile {
  /** 可选：该接入实例的默认模型（"provider/modelId"）；优先于全局默认模型，不覆盖用户已保存的个人默认模型。 */
  defaultModel?: string;
  /** 可选：该接入实例的角色/附加系统提示词；自动同步到用户 agentDir 的受管 APPEND_SYSTEM.md。 */
  systemPrompt?: string;
  /** 可选：该接入实例的默认工具集；仅在用户尚未显式配置 settings.json.defaultTools 时初始化。 */
  defaultTools?: string[];
  /** 可选：该接入实例的新用户资源模板目录（如 AGENTS.md、skills、prompts）；仅复制目标尚不存在的普通文件。 */
  templateDir?: string;
  /** 可选：该接入实例是否启用内置可选浏览器能力（覆盖全局 browser.enabled）。 */
  browserEnabled?: boolean;
  /** 可选：首次对话前是否要求用户执行 `/init <账号名>` 完成初始化。 */
  requireAccountInit?: boolean;
}

interface IncomingBase {
  /** 渠道标识，如 "feishu" / "slack" / "discord" */
  platform: string;
  /** 同一渠道类型下的必填命名接入实例。 */
  channelInstanceId: string;
  /** 渠道应用实例内的用户标识（如飞书 open_id） */
  platformUserId: string;
  /** 用户展示名，用于首次建立身份记录 */
  displayName?: string;
  /** 可选会话范围；省略时使用兼容的用户默认范围。 */
  conversationScope?: ConversationScope;
  /** 可选：渠道声明该接入实例是否要求首次 `/init <账号名>` 初始化（低于实例 profile 显式配置）。 */
  requireAccountInit?: boolean;
}

/** 用户直接发送的文本 */
export interface IncomingTextMessage extends IncomingBase {
  type: "text";
  text: string;
}

export interface IncomingAttachment {
  type: "image" | "file";
  /** 清理前的展示文件名；core 落盘时会再次规范化 */
  name: string;
  mimeType: string;
  size: number;
  /** base64 编码的完整内容，当前 v1 适用于有大小上限的聊天附件 */
  data: string;
}

/** 渠道媒体消息；可包含平台解析出的附带文字 */
export interface IncomingAttachmentMessage extends IncomingBase {
  type: "attachment";
  text?: string;
  attachments: IncomingAttachment[];
}

/** 用户在渠道原生控件中产生的交互 */
export interface IncomingInteraction extends IncomingBase {
  type: "interaction";
  /** 核心定义的稳定动作名，如 model.select */
  action: string;
  /** 渠道控件选择或提交的值 */
  value: string;
}

export type IncomingMessage =
  | IncomingTextMessage
  | IncomingAttachmentMessage
  | IncomingInteraction;

export type MessageStatusState = "processing" | "success" | "error" | "info";

export interface MessageStatusField {
  label: string;
  value: string;
}

/** 仅模型调用、占位和模型异常等需要展示运行备注的结果使用 */
export interface MessageStatus {
  state: MessageStatusState;
  label: string;
  detail?: string;
  fields?: MessageStatusField[];
}

export interface PickerOption {
  label: string;
  value: string;
}

export interface ActionConfirm {
  title: string;
  text: string;
}

/** 核心声明选择意图，具体使用下拉、按钮或编号列表由渠道决定 */
export interface PickerInteraction {
  type: "picker";
  action: string;
  placeholder: string;
  options: PickerOption[];
  selectedValue?: string;
  /** 可选：固定在选择器下方的辅助操作按钮（如设为默认、翻页、确认方式），避免埋在下拉列表末尾。 */
  actions?: ActionButton[];
  /** 可选：标记为已完成或锁定态，支持原位置灰留档。 */
  disabled?: boolean;
  disabledReason?: string;
}

/** 多选筛选意图；支持渠道使用原生下拉多选一次提交，文本渠道降级 fallbackText。 */
export interface MultiPickerInteraction {
  type: "multi_picker";
  action: string;
  placeholder: string;
  options: PickerOption[];
  selectedValues: string[];
  submitLabel: string;
  /** 可选：辅助操作按钮（如恢复全部模型）。 */
  actions?: ActionButton[];
  disabled?: boolean;
  disabledReason?: string;
}

/** 对有外部副作用的操作进行明确确认；渠道应使用主按钮和取消按钮 */
export interface ConfirmationInteraction {
  type: "confirmation";
  confirmAction: string;
  cancelAction: string;
  token: string;
  confirmLabel: string;
  cancelLabel: string;
  /** 可选二次确认弹窗标题与文案；未提供时渠道应使用通用确认提示而非硬编码业务文案。 */
  confirmTitle?: string;
  confirmText?: string;
  disabled?: boolean;
  disabledReason?: string;
}

export interface ActionButton {
  label: string;
  /** 核心定义的稳定动作名，如 model.select.default、provider.logout.confirm */
  action: string;
  /** 动作参数值 */
  value: string;
  style?: "primary" | "default" | "danger";
  /** 可选二次确认提示；支持的渠道在点击时弹出原生确认框后再回传 action。 */
  confirm?: ActionConfirm;
  disabled?: boolean;
  disabledReason?: string;
}

/** 一组轻量直达按钮（如进行中的停止按钮或快捷后续操作）；纯文本渠道降级使用 fallbackText。 */
export interface ActionsInteraction {
  type: "actions";
  buttons: ActionButton[];
}

export interface ToggleOption {
  label: string;
  checked: boolean;
  /** 核心定义的稳定动作名，如 settings.toggle */
  action: string;
  /** 勾选开启时回传的 value */
  checkedValue: string;
  /** 取消勾选时回传的 value */
  uncheckedValue: string;
  disabled?: boolean;
  disabledReason?: string;
}

/** 独立布尔开关列表；富交互渠道渲染为原生勾选器/开关，纯文本渠道降级使用 fallbackText。 */
export interface TogglesInteraction {
  type: "toggles";
  items: ToggleOption[];
}

export interface ItemListEntry {
  title: string;
  subtitle?: string;
  /** 只读状态标签（如管理员全局配置标注「全局」） */
  badge?: string;
  /** 该行右侧按当前状态展示的上下文操作按钮 */
  actions?: ActionButton[];
}

/** 异构状态对象管理列表；每行按状态展示行内操作按钮，底部可附一个新增/接入选择器。 */
export interface ItemListInteraction {
  type: "item_list";
  items: ItemListEntry[];
  addPicker?: Omit<PickerInteraction, "type" | "actions">;
}

export type MessageInteraction =
  | PickerInteraction
  | MultiPickerInteraction
  | ConfirmationInteraction
  | ActionsInteraction
  | TogglesInteraction
  | ItemListInteraction;

/** core 已完成权限和大小校验、可由渠道直接上传的出站附件 */
export interface OutgoingAttachment {
  type: "image" | "file";
  name: string;
  mimeType: string;
  size: number;
  data: string;
}

/** 核心层返回的渠道无关结构化结果 */
export interface OutgoingMessage {
  title?: string;
  /** 卡片等富呈现渠道使用的简洁正文 */
  text: string;
  /** 纯文本渠道使用的完整降级内容；未提供时使用 text */
  fallbackText?: string;
  /** 可选运行备注；纯命令通常不提供 */
  status?: MessageStatus;
  /** 可选原生交互意图 */
  interaction?: MessageInteraction;
  /** 可选出站附件；渠道不支持发送时至少显示正文中的降级提示 */
  attachments?: OutgoingAttachment[];
  /** 可选：仅用于动作已触发原流式卡片自行更新（如 chat.abort）时，提示渠道跳过覆盖更新。 */
  suppressUpdate?: boolean;
}

/** 渠道能力声明，供 daemon、诊断和未来动态降级使用 */
export interface PlatformCapabilities {
  /** 能否通过独立控制面安全收集秘密输入；秘密不得进入 IncomingMessage */
  secretInput: boolean;
  /** 支持哪些请求级非秘密输入。 */
  requestInput: Array<RequestInputRequest["type"]>;
  /** 能否关联回复原消息 */
  reply: boolean;
  /** 能否原地更新已发送消息 */
  update: boolean;
  /** 能否渲染富消息/卡片 */
  richMessage: boolean;
  /** 支持的结构化交互类型 */
  interactions: Array<MessageInteraction["type"]>;
  /** 是否支持流式增量输出 */
  streaming: boolean;
  /** 文件接收与发送能力分别声明 */
  files: { receive: boolean; send: boolean };
  /** 图片接收与发送能力分别声明 */
  images: { receive: boolean; send: boolean };
}

/** 模型运行中的渠道无关增量快照；text 是截至当前的完整正文，不是单个 token */
export interface OutgoingProgress {
  text: string;
  status?: MessageStatus;
  /** 可选：运行中提供的交互控件（如「停止生成」按钮），最终回复卡片会自动替换移除。 */
  interaction?: MessageInteraction;
}

export interface RequestInputOption {
  label: string;
  value: string;
  description?: string;
}

/** 认证等请求级非秘密输入；不会转换为 IncomingMessage 或 slash command。 */
export interface RequestInputRequest {
  type: "select" | "text" | "manual_code";
  purpose: "authentication";
  providerId: string;
  title: string;
  message: string;
  placeholder?: string;
  options?: RequestInputOption[];
  maxLength?: number;
  timeoutMs?: number;
}

export interface SecretInputRequest {
  /** 用于卡片标题和审计的非敏感用途标识 */
  purpose: "api_key" | "auth_secret";
  /** 非敏感供应商标识 */
  providerId: string;
  title: string;
  message: string;
  placeholder?: string;
  /** 渠道必须在本地限制输入长度；当前飞书 Card 2.0 上限为 1000 */
  maxLength?: number;
  timeoutMs?: number;
}

/** 单次渠道请求的临时控制面，不属于可持久化的入站消息数据 */
export interface PlatformRequestContext {
  /** 渠道支持更新时提供；核心可忽略其失败并继续生成最终结果 */
  onProgress?: (progress: OutgoingProgress) => Promise<void>;
  /**
   * 独立秘密输入通道。返回值只能直接交给认证实现，不得写入命令字符串、
   * IncomingMessage、Agent prompt、session、普通日志或持久化队列。
   */
  requestSecret?: (request: SecretInputRequest) => Promise<string>;
  /** 请求级非秘密认证输入；结果只返回给当前认证调用，不进入消息历史。 */
  requestInput?: (request: RequestInputRequest) => Promise<string>;
}

export type PlatformMessageHandler = (
  message: IncomingMessage,
  context?: PlatformRequestContext,
) => Promise<OutgoingMessage>;

export interface PlatformAdapter {
  /** 全局唯一、稳定的小写渠道标识 */
  readonly platform: string;
  /** 当前实现真实可用的能力，不声明规划中的能力 */
  readonly capabilities: PlatformCapabilities;

  /** 初始化渠道、注册事件并开始监听 */
  initialize(handler: PlatformMessageHandler): Promise<void>;

  /** 停止监听并释放 SDK、网络和定时器资源 */
  shutdown(): Promise<void>;
}
