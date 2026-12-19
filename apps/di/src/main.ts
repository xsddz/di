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
import { registerUserCommand } from "./commands/user.js";
import { registerWorkerCommand } from "./commands/worker.js";
import { CLI_VERSION } from "./version.js";

const program = new Command();
program
  .name("di")
  .description("多用户 AI 助手服务")
  .version(CLI_VERSION)
  .option("--data-dir <path>", "数据目录（默认优先使用已保存配置，其次 PI_SERVICE_DATA_DIR 或 ./data）")
  .showSuggestionAfterError()
  .showHelpAfterError();

registerSetupCommand(program);
registerInitCommand(program);
registerDoctorCommand(program);
registerChannelCommand(program);
registerServiceCommand(program);
registerAskCommand(program);
registerDaemonCommand(program);
registerAdminCommand(program);
registerUserCommand(program);
registerInstallManagementCommands(program);
registerWorkerCommand(program);
program.action(() => program.outputHelp());

program.parseAsync().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
