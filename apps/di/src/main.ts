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
  .showHelpAfterError();

registerAskCommand(program);
registerDaemonCommand(program);
registerAdminCommand(program);
registerUserCommand(program);
program.action(() => program.outputHelp());

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
