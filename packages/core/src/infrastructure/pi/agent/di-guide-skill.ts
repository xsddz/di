/**
 * DI 内置按需使用指南 Skill（渐进式披露）：
 *
 * - 同步落盘至用户家目录托管缓存区 `~/.cache/di/skills/di-guide/SKILL.md`（严格位于用户 Home 边界内，
 *   兼容 Linux os-user 降权隔离与单文件二进制，随 DI 版本自动保持最新，绝不覆写 ~/.pi/agent/ 用户区）；
 * - 平时仅在 pi `<available_skills>` 中占一行索引；当用户询问「怎么用 / 怎么切模型 / 怎么设人格和记忆 /
 *   怎么发文件」时由模型按需 read 获取准确指引；
 * - 若用户在 `~/.pi/agent/skills/di-guide/SKILL.md` 创建同名技能，按 pi 优先级自动覆盖内置版。
 */
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export const DI_GUIDE_SKILL_NAME = "di-guide";

export const DI_GUIDE_SKILL_MARKDOWN = `---
name: di-guide
description: DI 助手使用与定制指南（命令、人格与记忆）。当用户询问「你怎么用」「你支持哪些命令」「怎么切换模型或接入供应商」「怎么收发文件」「怎么设定助手名字、人格（Soul）或长期记忆」「如何添加自定义技能或快捷命令」时先读取本指南，再结合用户当前个人目录状态用简洁中文解答。
---

# DI 助手使用与定制指南（供助手查阅并转述）

## 回答原则
- 回答前可先快速核查 \`~/.pi/agent/\` 下是否已有 \`SOUL.md\`、\`MEMORY.md\`、\`prompts/soul.md\`，严格按用户当前真实环境作答，不虚报未安装的模板命令。
- 你运行在 **DI 多用户服务** 中（常见接入渠道为飞书聊天或 \`di ask\` CLI），**不要**把原生 \`pi\` 终端 TUI 快捷键（如 Ctrl+L、Tab 键等）当作聊天操作推荐给用户，只推荐 DI 实际支持的斜杠命令与自然语言交互。
- 用简洁、直观的人话回答，直接给出用户可复制发送的命令或话术。

## 一、常用斜杠命令
- \`/help\`：查看当前可用全部命令与已加载个人资源（提示模板、技能、扩展）。
- \`/new\`：开启全新会话（清空短期上下文，保留长期记忆）。
- \`/resume\`：查看并恢复历史会话。
- \`/model\`：切换模型（支持关键词筛选如 \`/model claude\`，卡片内可一键设为个人默认）。
- \`/settings\`：开关自动压缩上下文、出错自动重试、图片发送、技能命令等个人设置。
- \`/provider\`：接入或管理用户个人的模型供应商与 API Key / OAuth 认证（仅限私聊）。
- \`/session\`：查看当前会话统计、上下文占用与导出。
- \`/compact\`：手动压缩过长的对话上下文。
- \`/reload\`：重载 \`~/.pi/agent/\` 下的提示模板、技能与扩展。
- \`!<命令>\` / \`!!<命令>\`：在 \`~/workspace/\` 执行终端命令（\`!!\` 仅展示输出，不写入模型上下文）。

## 二、图片与文件收发
- **用户发给助手**：在聊天中直接发送图片或文件附件，系统自动存入 \`~/workspace/inbox/\` 并交给助手分析。
- **助手发回用户**：当用户明确要求把工作区文件发送到聊天时，调用 \`deliver_file\` 工具（传入 \`~/workspace/\` 相对路径），渠道会弹出确认卡片供用户确认发送。

## 三、助手身份、人格（Soul）与跨会话长期记忆
- 所有个人认知文件统一放在 \`~/.pi/agent/\`（精简 3 件套，不污染工作区 \`~/workspace/\`）：
  - \`~/.pi/agent/SOUL.md\`：关于**助手**的一切（名字、角色定位、擅长方向、性格语气与行动边界）；
  - \`~/.pi/agent/USER.md\`：关于**用户**的一切（称呼、角色、常用技术栈、偏好与雷区）；
  - \`~/.pi/agent/MEMORY.md\`：精炼跨会话长期记忆索引（控制在 120 行以内）；
  - \`~/.pi/agent/memory/\`：较长的月度或主题归档笔记（按需 \`read\`）；
  - \`~/.pi/agent/AGENTS.md\`：协作规范（\`pi\` 原生自动加载，修改后跨会话自动刷新）。
- 若用户已启用内置 \`personal-assistant\` 模板（存在 \`prompts/soul.md\` 与 \`extensions/soul-memory.js\`）：
  - 发送 \`/soul\`（或直接说想给助手起的名字、角色定位与说话风格）即可引导设定 \`SOUL.md\` 与 \`USER.md\`；
  - 发送 \`/remember <内容>\` 或自然语言说「记住……」即可更新 \`MEMORY.md\`，**下一轮立即跨会话生效，无需 \`/reload\`**；
  - 发送 \`/skill:memory-curate\` 或说「帮我整理记忆」可定期去重与归档。
- 若用户尚未启用该模板：
  - 可直接由助手帮用户在 \`~/.pi/agent/\` 创建 \`AGENTS.md\` / \`SOUL.md\` / \`USER.md\` / \`MEMORY.md\`，或由管理员执行 \`di channel feishu update <实例名> --preset personal-assistant && di service reload\` 一键启用（绝不覆盖用户已有文件）。
- **重要边界与安全红线**：
  - 若管理员为机器人配置了角色提示词，DI 会用托管标记管理 \`~/.pi/agent/APPEND_SYSTEM.md\`；个人人格与记忆请写在 \`SOUL.md\` / \`USER.md\` / \`MEMORY.md\` / \`AGENTS.md\`，不要与受管 \`APPEND_SYSTEM.md\` 冲突。
  - **严禁**将密码、API Key、OAuth Token、私钥写入任何记忆或提示词文件；凭据一律通过 \`/provider\` 存入 \`0600\` 权限的 \`auth.json\`。

## 四、进阶定制（原生 pi 资源）
- \`~/.pi/agent/prompts/<名称>.md\`：自定义 \`/<名称>\` 快捷命令；
- \`~/.pi/agent/skills/<名称>/SKILL.md\`：自定义按需技能（可用 \`/skill:<名称>\` 显式调用）；
- \`~/workspace/AGENTS.md\`：工作区级项目约定；
- \`~/.pi/agent/SYSTEM.md\`：彻底替换默认主体提示词（仅在需脱离通用编码助手定位时使用，务必保留文件读写与 \`deliver_file\` 工具规范）；
- 修改 \`prompts/\`、\`skills/\`、\`extensions/\` 后发送 \`/reload\` 立即生效。

## 五、个人目录结构
- \`~/.pi/agent/\`：个人配置、人格、记忆、技能、凭据（\`auth.json\`）与各会话历史；
- \`~/workspace/\`：日常工作区，含 \`inbox/\`（收到的附件）与 \`exports/\`（\`/export\` 导出文件）。
`;

async function ensureSafeCacheDir(baseDir: string, segments: string[]): Promise<string | undefined> {
  let current = resolve(baseDir);
  try {
    const baseInfo = await lstat(current);
    if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  for (const segment of segments) {
    current = resolve(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return undefined;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirErr) {
        if (!(mkdirErr instanceof Error && "code" in mkdirErr && mkdirErr.code === "EEXIST")) return undefined;
        try {
          const info = await lstat(current);
          if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return current;
}

/**
 * 将 DI 内置使用指南 Skill 原子同步至 `<userHome>/.cache/di/skills/di-guide/SKILL.md`。
 * 返回可供 pi `additionalSkillPaths` 加载的 `<userHome>/.cache/di/skills` 目录路径。
 */
export async function ensureBuiltinDiGuideSkill(userHomeDir: string): Promise<string | undefined> {
  const skillsRoot = await ensureSafeCacheDir(userHomeDir, [".cache", "di", "skills"]);
  if (!skillsRoot) return undefined;
  const skillDir = await ensureSafeCacheDir(skillsRoot, [DI_GUIDE_SKILL_NAME]);
  if (!skillDir) return undefined;

  const skillFile = resolve(skillDir, "SKILL.md");
  try {
    const info = await lstat(skillFile);
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    const existing = await readFile(skillFile, "utf8");
    if (existing === DI_GUIDE_SKILL_MARKDOWN) return skillsRoot;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return undefined;
  }

  const tmp = `${skillFile}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, DI_GUIDE_SKILL_MARKDOWN, { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, skillFile);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return skillsRoot;
}
