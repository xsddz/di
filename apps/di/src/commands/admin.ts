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

function examples(command: Command, lines: string[]): Command {
  return command.addHelpText("after", `\n示例：\n${lines.map((line) => `  ${line}`).join("\n")}\n`);
}

export function registerAdminCommand(program: Command): void {
  const admin = examples(
    program.command("admin").description("管理模型、用户、角色和活动 runtime"),
    [
      "di admin model list",
      "di admin user disable u_abc123",
      "di admin role grant u_abc123",
      "di admin runtime list",
    ],
  );
  admin.action(() => admin.outputHelp());

  const model = admin.command("model").description("查看全局模型目录");
  model.action(() => model.outputHelp());
  model.command("list").description("列出全局 Provider 及模型").action(() => executeAdmin("model list"));

  const user = admin.command("user").description("查看和管理内部用户");
  user.action(() => user.outputHelp());
  user.command("list").description("列出内部用户、角色和状态").action(() => executeAdmin("user list"));
  examples(
    user.command("merge")
      .description("将来源用户的身份绑定转移到目标用户；不合并 Home、Session、配置或文件")
      .argument("<from>", "来源内部用户 ID")
      .argument("<to>", "目标内部用户 ID")
      .action((from: string, to: string) => executeAdmin(`user merge ${from} ${to}`)),
    ["di admin user merge u_source u_target"],
  );
  user.command("enable")
    .description("启用用户")
    .argument("<userId>", "内部用户 ID")
    .action((userId: string) => executeAdmin(`user enable ${userId}`));
  user.command("disable")
    .description("禁用用户并终止其活动 runtime")
    .argument("<userId>", "内部用户 ID")
    .action((userId: string) => executeAdmin(`user disable ${userId}`));

  const role = admin.command("role").alias("admin").description("授予或撤销管理员角色");
  role.action(() => role.outputHelp());
  role.command("grant")
    .description("授予管理员角色")
    .argument("<userId>", "内部用户 ID")
    .action((userId: string) => executeAdmin(`admin grant ${userId}`));
  role.command("revoke")
    .description("撤销管理员角色")
    .argument("<userId>", "内部用户 ID")
    .action((userId: string) => executeAdmin(`admin revoke ${userId}`));

  const runtime = admin.command("runtime").description("查看或控制活动 Agent runtime");
  runtime.action(() => runtime.outputHelp());
  runtime.command("list").description("列出活动 runtime、Scope、队列和缓存状态").action(() => executeAdmin("runtime list"));
  runtime.command("abort")
    .description("中止用户所有 Scope 的活动操作并取消等待请求")
    .argument("<userId>", "内部用户 ID")
    .action((userId: string) => executeAdmin(`runtime abort ${userId}`));
  runtime.command("invalidate")
    .description("使用户所有 Scope 的 runtime 缓存失效")
    .argument("<userId>", "内部用户 ID")
    .action((userId: string) => executeAdmin(`runtime invalidate ${userId}`));
}
