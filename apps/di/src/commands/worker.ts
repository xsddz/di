import type { Command } from "commander";
import { runPiWorker } from "@di/core";

function nonNegativeInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error("必须是非负整数。");
  return parsed;
}

/** 内部隐藏命令：由控制面 di daemon 按用户 UID 降权拉起，不暴露在公开帮助列表。 */
export function registerWorkerCommand(program: Command): void {
  program
    .command("_worker", { hidden: true })
    .description("内部隔离用户 Worker 进程（由控制面调度）")
    .option("--expect-uid <uid>", "强校验当前进程 UID（非零）", nonNegativeInt)
    .option("--expect-gid <gid>", "强校验当前进程 GID", nonNegativeInt)
    .action(async (options: { expectUid?: number; expectGid?: number }) => {
      await runPiWorker({
        expectUid: options.expectUid,
        expectGid: options.expectGid,
      });
    });
}
