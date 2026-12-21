#!/usr/bin/env node
import { Command } from "commander";
import { registerAdminCommand } from "./commands/admin.js";
import { registerAskCommand } from "./commands/ask.js";
import { registerChannelCommand } from "./commands/channel.js";
import { registerDaemonCommand } from "./commands/daemon.js";
import { registerDoctorCommand } from "./commands/doctor.js";
import { registerInitCommand } from "./commands/init.js";
import { registerInstallManagementCommands } from "./commands/manage-install.js";
import { registerServiceCommand } from "./commands/service.js";
import { registerSetupCommand } from "./commands/setup.js";
import { registerWorkerCommand } from "./commands/worker.js";
import { CLI_VERSION } from "./version.js";

const program = new Command();
program
  .name("di")
  .description("多用户 AI 助手服务")
  .version(CLI_VERSION)
  .option("--data-dir <path>", "数据目录（优先级：--data-dir > PI_SERVICE_DATA_DIR > 已保存默认目录 > ./data）")
  .showSuggestionAfterError()
  .showHelpAfterError();

registerSetupCommand(program);
registerServiceCommand(program);
registerChannelCommand(program);
registerAdminCommand(program);
registerAskCommand(program);
registerDoctorCommand(program);
registerInstallManagementCommands(program);
registerInitCommand(program);
registerDaemonCommand(program);
registerWorkerCommand(program);
program.action(() => program.outputHelp());

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
