import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { OutgoingAttachment } from "../../ports/platform/types.js";
import type { UserSpace } from "../userspace/user-space.js";

const DELIVERY_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_DELIVERIES = 1_000;
const MAX_PENDING_PER_USER = 5;

export interface FileDeliveryProposal {
  token: string;
  relativePath: string;
  name: string;
  size: number;
  mimeType: string;
  expiresAt: number;
}

interface PendingFileDelivery extends FileDeliveryProposal {
  userId: string;
  sha256: string;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function mediaType(data: Buffer): { type: "image" | "file"; mimeType: string } {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { type: "image", mimeType: "image/png" };
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { type: "image", mimeType: "image/jpeg" };
  }
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return { type: "image", mimeType: "image/webp" };
  }
  return { type: "file", mimeType: "application/octet-stream" };
}

export class FileDeliveryService {
  private readonly pending = new Map<string, PendingFileDelivery>();

  constructor(private readonly userSpace: UserSpace) {}

  private sweep(forInsert = false): void {
    const now = Date.now();
    for (const [token, delivery] of this.pending) {
      if (delivery.expiresAt <= now) this.pending.delete(token);
    }
    if (!forInsert) return;
    while (this.pending.size >= MAX_PENDING_DELIVERIES) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pending.delete(oldest);
    }
  }

  async propose(userId: string, relativePath: string): Promise<FileDeliveryProposal> {
    // 先校验并读取文件，避免失败破坏用户已有的有效确认提案
    const file = await this.userSpace.readWorkspaceFile(userId, relativePath);
    const media = mediaType(file.data);
    // 先淘汰过期项并执行每用户上限，再按全局上限驱逐，避免满载时误删其他用户的有效提案
    this.sweep(false);
    const userTokens: string[] = [];
    for (const [token, delivery] of this.pending) {
      if (delivery.userId === userId) userTokens.push(token);
    }
    while (userTokens.length >= MAX_PENDING_PER_USER) {
      const oldest = userTokens.shift();
      if (oldest) this.pending.delete(oldest);
    }
    this.sweep(true);
    const proposal: PendingFileDelivery = {
      token: `fd_${randomUUID()}`,
      userId,
      relativePath: file.relativePath,
      name: basename(file.relativePath) || "file",
      size: file.size,
      mimeType: media.mimeType,
      sha256: sha256(file.data),
      expiresAt: Date.now() + DELIVERY_TTL_MS,
    };
    this.pending.set(proposal.token, proposal);
    return {
      token: proposal.token,
      relativePath: proposal.relativePath,
      name: proposal.name,
      size: proposal.size,
      mimeType: proposal.mimeType,
      expiresAt: proposal.expiresAt,
    };
  }

  async confirm(userId: string, token: string): Promise<OutgoingAttachment> {
    this.sweep(false);
    const proposal = this.pending.get(token);
    if (!proposal || proposal.userId !== userId) throw new Error("文件发送请求不存在或已过期。");

    // 一次性 token：无论后续校验或渠道上传是否成功，都不可重复消费。
    this.pending.delete(token);
    const file = await this.userSpace.readWorkspaceFile(userId, proposal.relativePath);
    if (file.size !== proposal.size || sha256(file.data) !== proposal.sha256) {
      throw new Error("文件在确认前已发生变化，请重新发起发送请求。");
    }
    const media = mediaType(file.data);
    return {
      type: media.type,
      name: proposal.name,
      mimeType: media.mimeType,
      size: file.size,
      data: file.data.toString("base64"),
    };
  }

  cancel(userId: string, token: string): boolean {
    this.sweep();
    const proposal = this.pending.get(token);
    if (!proposal || proposal.userId !== userId) return false;
    this.pending.delete(token);
    return true;
  }

  async executeDeliveryTool(userId: string, relativePath: string): Promise<{
    text: string;
    details: { type: "file_delivery_proposal"; proposal: FileDeliveryProposal };
  }> {
    const proposal = await this.propose(userId, relativePath);
    return {
      text: `Prepared ${proposal.relativePath} for delivery. The user must confirm before it is sent.`,
      details: { type: "file_delivery_proposal", proposal },
    };
  }
}
