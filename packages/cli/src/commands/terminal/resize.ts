import type { Command } from "commander";
import type { OutputSchema, SingleResult } from "../../output/index.js";
import {
  connectTerminalClient,
  toTerminalCommandError,
  type TerminalCommandOptions,
} from "./shared.js";

interface TerminalSize {
  rows: number;
  cols: number;
}

export interface TerminalResizeRow extends TerminalSize {
  terminalId: string;
}

const resizeSchema: OutputSchema<TerminalResizeRow> = {
  idField: "terminalId",
  columns: [
    { header: "TERMINAL", field: "terminalId" },
    { header: "ROWS", field: "rows" },
    { header: "COLS", field: "cols" },
  ],
};

export async function runResizeCommand(
  terminalId: string,
  options: TerminalCommandOptions & Partial<TerminalSize>,
  _command: Command,
): Promise<SingleResult<TerminalResizeRow>> {
  const { daemonClient, close } = await connectTerminalClient(options.daemonTarget);
  try {
    const { rows, cols } = options;
    if (rows === undefined || cols === undefined) throw new Error("--rows and --cols are required");
    const result = await daemonClient.resizeTerminal({ terminalId, rows, cols, intent: "claim" });
    if (result.error || !result.applied) throw new Error(result.error ?? "Resize was not applied");
    return { type: "single", data: { terminalId, rows, cols }, schema: resizeSchema };
  } catch (error) {
    throw toTerminalCommandError("TERMINAL_RESIZE_FAILED", "resize terminal", error);
  } finally {
    await close().catch(() => {});
  }
}
