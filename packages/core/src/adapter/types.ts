/**
 * PlatformAdapter：渠道接入的标准接口。
 *
 * 每个渠道（飞书/CLI/未来的 Slack、桌面端）实现此接口，自闭环完成
 * 事件接收、消息解析与回复发送；核心层通过该接口与渠道解耦。
 *
 * MVP 阶段仅需文本消息能力；流式回复、文件收发、交互卡片等
 * 以可选能力的形式在后续阶段扩展（见 docs/00-overview.md）。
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

/** 核心层回给渠道的一条出站消息 */
export interface OutgoingMessage {
  /** 回复文本 */
  text: string;
}

export interface PlatformAdapter {
  /** 平台标识 */
  readonly platform: string;

  /**
   * 初始化渠道并开始监听消息。
   * @param handler 收到用户消息时回调；返回值即需要回复给用户的文本
   */
  initialize(handler: (message: IncomingMessage) => Promise<OutgoingMessage>): Promise<void>;

  /** 停止监听并释放资源 */
  shutdown(): Promise<void>;
}
