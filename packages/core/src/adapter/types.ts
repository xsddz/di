/**
 * PlatformAdapter v1：核心与渠道之间的稳定协议。
 *
 * 核心只理解标准化文本、交互意图和结构化输出；渠道自行负责 SDK、事件、
 * 回复关联、卡片、回调、流式更新、媒体和降级策略。
 */

interface IncomingBase {
  /** 渠道标识，如 "feishu" / "slack" / "discord" */
  platform: string;
  /** 渠道内用户标识（如飞书 open_id） */
  platformUserId: string;
  /** 用户展示名，用于首次自动开通 */
  displayName?: string;
}

/** 用户直接发送的文本 */
export interface IncomingTextMessage extends IncomingBase {
  type: "text";
  text: string;
}

/** 用户在渠道原生控件中产生的交互 */
export interface IncomingInteraction extends IncomingBase {
  type: "interaction";
  /** 核心定义的稳定动作名，如 model.select */
  action: string;
  /** 渠道控件选择或提交的值 */
  value: string;
}

export type IncomingMessage = IncomingTextMessage | IncomingInteraction;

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

/** 核心声明选择意图，具体使用下拉、按钮或编号列表由渠道决定 */
export interface PickerInteraction {
  type: "picker";
  action: string;
  placeholder: string;
  options: PickerOption[];
  selectedValue?: string;
}

export type MessageInteraction = PickerInteraction;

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
}

/** 渠道能力声明，供 daemon、诊断和未来动态降级使用 */
export interface PlatformCapabilities {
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
  /** 是否支持接收或发送文件 */
  files: boolean;
  /** 是否支持接收或发送图片 */
  images: boolean;
}

export interface PlatformAdapter {
  /** 全局唯一、稳定的小写渠道标识 */
  readonly platform: string;
  /** 当前实现真实可用的能力，不声明规划中的能力 */
  readonly capabilities: PlatformCapabilities;

  /** 初始化渠道、注册事件并开始监听 */
  initialize(handler: (message: IncomingMessage) => Promise<OutgoingMessage>): Promise<void>;

  /** 停止监听并释放 SDK、网络和定时器资源 */
  shutdown(): Promise<void>;
}
