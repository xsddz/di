import type { Command } from "commander";
import { PiService } from "@di/core";

export function registerUserCommand(program: Command): void {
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
}
