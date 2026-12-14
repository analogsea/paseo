import { z } from "zod";
import { TerminalActivitySchema } from "@getpaseo/protocol/terminal-activity";

const TerminalSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  cwd: z.string(),
  name: z.string(),
  title: z.string().optional(),
  activity: TerminalActivitySchema.nullable().optional(),
});

export type PaseoTerminal = z.infer<typeof TerminalSchema>;

export function parseTerminal(value: unknown): PaseoTerminal {
  const parsed = TerminalSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid terminal payload");
  return parsed.data;
}
