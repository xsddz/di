import type { Command } from "commander";
import { PiService } from "@di/core";

export function registerAdminCommand(program: Command): void {
  program
    .command("admin")
    .description("管理命令（model/user/admin/runtime）")
    .argument("<args...>", "管理命令及参数")
    .action(async (args: string[]) => {
      const service = new PiService();
      try {
        console.log(await service.admin.execute(args.join(" ")));
      } finally {
        await service.shutdown();
      }
    });
}
