#!/usr/bin/env node
import { Command } from "commander";
import { registerAdminCommand } from "./commands/admin.js";
import { registerAskCommand } from "./commands/ask.js";
import { registerDaemonCommand } from "./commands/daemon.js";
import { registerUserCommand } from "./commands/user.js";

const program = new Command();
program
  .name("di")
  .description("多用户 AI 助手服务")
  .version("0.1.0")
  .showSuggestionAfterError()
  .showHelpAfterError()
  .addHelpText("after", `
参数约定：
  <value>   必填参数
  [value]   可选参数
  ...       可接收多个值

示例：
  di ask "你好"
  di ask '!git status'
  di daemon --feishu-enabled
  di admin user list
  di user
`);

registerAskCommand(program);
registerDaemonCommand(program);
registerAdminCommand(program);
registerUserCommand(program);
program.action(() => program.outputHelp());

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
