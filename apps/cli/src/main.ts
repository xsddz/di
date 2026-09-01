#!/usr/bin/env node
/**
 * CLI 入口：通过进程内 CliAdapter 复用渠道协议，不经过 daemon 进程。
 *
 * 命令：
 *   di ask <message...>          一次性对话（本地用户）
 *   di admin <args...>           管理命令（model list / user list / user merge …）
 *   di user                      显示当前本地用户信息
 */
import { Command } from "commander";
import { PiService } from "@di/core";
import { CliAdapter } from "./cli-adapter.js";

const program = new Command();
program.name("di").description("多用户 AI 助手服务 CLI").version("0.1.0");

program
  .command("ask")
  .description("发送一条消息并返回回复（本地用户，命令/对话均支持）")
  .argument("<message...>", "消息内容")
  .action(async (message: string[]) => {
    const service = new PiService();
    const cli = new CliAdapter({ message: message.join(" ") });
    try {
      await cli.initialize((incoming, context) => service.handleChannelMessage(incoming, context));
    } finally {
      await cli.shutdown();
      await service.shutdown();
    }
  });

program
  .command("admin")
  .description("管理命令（model list / user list / user merge <from> <to>）")
  .argument("<args...>", "管理命令及参数")
  .action(async (args: string[]) => {
    const service = new PiService();
    try {
      // CLI 视为可信入口，直接以管理员身份执行
      console.log(await service.admin.execute(args.join(" ")));
    } finally {
      await service.shutdown();
    }
  });

program
  .command("user")
  .description("显示当前本地用户信息")
  .action(async () => {
    const service = new PiService();
    try {
      const user = await service.getLocalUser();
      await service.userSpace.ensureHome(user.userId);
      console.log(`用户：${user.displayName}（${user.userId}）`);
      console.log(`家目录：${service.userSpace.home(user.userId)}`);
      console.log(`工作区：${service.userSpace.workspace(user.userId)}`);
    } finally {
      await service.shutdown();
    }
  });

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
