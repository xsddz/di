import type { Command } from "commander";
import { PiService } from "@di/core";
import { resolveEffectiveDataDir } from "../config/cli-defaults.js";

export function registerUserCommand(program: Command): void {
  program
    .command("user")
    .description("显示当前本地用户信息")
    .option("--data-dir <path>", "数据目录")
    .action(async function (this: Command, options: { dataDir?: string }) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const dataDir = resolveEffectiveDataDir(options.dataDir ?? globals.dataDir, process.env);
      const service = new PiService({ dataDir });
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
}
