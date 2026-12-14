import { z } from "zod";

export const WireReplyRuleSchema = z.object({
  source: z.string(),
  flags: z.string(),
});
// Persisted settings and tool arguments still reject typos.
export const ReplyRuleSchema = WireReplyRuleSchema.strict();
export type ReplyRule = z.infer<typeof ReplyRuleSchema>;
