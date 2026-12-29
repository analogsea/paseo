import type { Command } from "commander";
import { isHumanOutput, type ListResult } from "../../output/index.js";
import { scheduleSchema } from "./schema.js";
import {
  connectScheduleClient,
  matchesScheduleStatus,
  toScheduleCommandError,
  toScheduleRow,
  type ScheduleCommandOptions,
  type ScheduleRow,
} from "./shared.js";

export async function runLsCommand(
  options: ScheduleCommandOptions & { all?: boolean; status?: "active" | "ended" | "all" },
  _command: Command,
): Promise<ListResult<ScheduleRow>> {
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    const payload = await client.scheduleList();
    if (payload.error) {
      throw new Error(payload.error);
    }
    const now = Date.now();
    const schedules = payload.schedules.filter((schedule) =>
      matchesScheduleStatus(schedule, options.status, now),
    );
    const visible = options.all
      ? schedules
      : schedules.filter((schedule) => schedule.target.type === "new-agent");
    const hiddenCount = schedules.length - visible.length;
    if (hiddenCount > 0 && isHumanOutput(options)) {
      console.error(
        `Schedules targeting existing agents: ${hiddenCount} hidden. Use --all to include them.`,
      );
    }
    return {
      type: "list",
      data: visible.map(toScheduleRow),
      schema: scheduleSchema,
    };
  } catch (error) {
    throw toScheduleCommandError("SCHEDULE_LIST_FAILED", "list schedules", error);
  } finally {
    await client.close().catch(() => {});
  }
}
