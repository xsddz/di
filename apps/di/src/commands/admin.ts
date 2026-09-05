import type { Command } from "commander";
import { PiService } from "@di/core";

async function executeAdmin(args: string): Promise<void> {
  const service = new PiService();
  try {
    console.log(await service.admin.execute(args));
  } finally {
    await service.shutdown();
  }
}

export function registerAdminCommand(program: Command): void {
  const admin = program.command("admin").description("管理模型、用户、权限和活动 runtime");
  admin.action(() => admin.outputHelp());

  const model = admin.command("model").description("管理全局模型目录");
  model.action(() => model.outputHelp());
  model.command("list")
    .description("列出全局 Provider 及模型")
    .action(() => executeAdmin("model list"));

  const user = admin.command("user").description("管理内部用户");
  user.action(() => user.outputHelp());
  user.command("list")
    .description("列出内部用户、权限和状态")
    .action(() => executeAdmin("user list"));
  user.command("merge")
    .description("转移身份绑定，不合并用户数据")
    .argument("<from>", "来源用户 ID")
    .argument("<to>", "目标用户 ID")
    .action((from: string, to: string) => executeAdmin(`user merge ${from} ${to}`));
  user.command("enable")
    .description("启用用户")
    .argument("<userId>", "用户 ID")
    .action((userId: string) => executeAdmin(`user enable ${userId}`));
  user.command("disable")
    .description("禁用用户并终止其活动 runtime")
    .argument("<userId>", "用户 ID")
    .action((userId: string) => executeAdmin(`user disable ${userId}`));

  admin.command("grant")
    .description("授予用户管理员权限")
    .argument("<userId>", "用户 ID")
    .action((userId: string) => executeAdmin(`admin grant ${userId}`));
  admin.command("revoke")
    .description("撤销用户管理员权限")
    .argument("<userId>", "用户 ID")
    .action((userId: string) => executeAdmin(`admin revoke ${userId}`));

  const runtime = admin.command("runtime").description("管理活动 Agent runtime");
  runtime.action(() => runtime.outputHelp());
  runtime.command("list")
    .description("列出活动 runtime")
    .action(() => executeAdmin("runtime list"));
  runtime.command("abort")
    .description("中止用户的活动操作并取消等待请求")
    .argument("<userId>", "用户 ID")
    .action((userId: string) => executeAdmin(`runtime abort ${userId}`));
  runtime.command("invalidate")
    .description("使用户的 runtime 缓存失效")
    .argument("<userId>", "用户 ID")
    .action((userId: string) => executeAdmin(`runtime invalidate ${userId}`));
}
