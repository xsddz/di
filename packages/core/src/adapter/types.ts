/**
 * PlatformAdapter：渠道接入的标准接口。
 *
 * 核心层返回结构化消息；渠道负责将其渲染为文本、卡片或其他原生交互。
 */

/** 渠道上报给核心层的一条入站消息 */
export interface IncomingMessage {
  /** 渠道标识，如 "feishu" / "local" */
  platform: string;
  /** 渠道内的用户标识（如飞书 open_id） */
  platformUserId: string;
  /** 用户展示名（渠道可提供，用于自动开通时的回填） */
  displayName?: string;
  /** 纯文本内容 */
  text: string;
}

export type MessageStatusState = "processing" | "success" | "error" | "info";

export interface MessageStatusField {
  label: string;
  value: string;
}

/** 渠道可展示在固定状态区中的信息 */
export interface MessageStatus {
  state: MessageStatusState;
  label: string;
  /** 简短的次要状态信息 */
  detail?: string;
  /** 模型、上下文、会话等结构化运行信息 */
  fields?: MessageStatusField[];
}

export interface PickerOption {
  label: string;
  value: string;
}

/** 核心声明交互意图，具体控件由渠道自行渲染 */
export interface PickerInteraction {
  type: "picker";
  /** 回调动作标识 */
  action: string;
  placeholder: string;
  options: PickerOption[];
  selectedValue?: string;
}

export type MessageInteraction = PickerInteraction;

/** 核心层回给渠道的一条结构化出站消息 */
export interface OutgoingMessage {
  /** 卡片/消息标题；渠道不支持时可忽略 */
  title?: string;
  /** 主要回复文本（卡片渠道使用简洁版本） */
  text: string;
  /** 文本渠道可使用的完整降级内容；未提供时使用 text */
  fallbackText?: string;
  /** 固定状态区 */
  status?: MessageStatus;
  /** 可选的渠道原生交互 */
  interaction?: MessageInteraction;
}

export interface PlatformAdapter {
  readonly platform: string;

  /** 初始化渠道并开始监听消息 */
  initialize(handler: (message: IncomingMessage) => Promise<OutgoingMessage>): Promise<void>;

  /** 停止监听并释放资源 */
  shutdown(): Promise<void>;
}
