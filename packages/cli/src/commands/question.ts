import { Command } from "commander";
import { z } from "zod";
import { text } from "node:stream/consumers";
import { connectToDaemon } from "../utils/client.js";
import { addJsonAndDaemonHostOptions, withGlobalOptions } from "../utils/command-options.js";
import type { CommandOptions } from "../output/index.js";

const input = z.object({ answers: z.record(z.string(), z.string()) }).strict();

export function createQuestionCommand(): Command {
  const command = new Command("question").description(
    "Inspect and answer an exact pending question (Codex or Claude)",
  );
  addJsonAndDaemonHostOptions(
    command.command("capabilities").description("Check daemon question support"),
  ).action(
    withGlobalOptions(async (options: CommandOptions) => {
      const client = await connectToDaemon({ target: options.daemonTarget });
      try {
        console.log(JSON.stringify({ questionV1: client.supportsQuestions() }));
      } finally {
        await client.close();
      }
    }),
  );
  for (const action of ["show", "answer"] as const) {
    addJsonAndDaemonHostOptions(
      command
        .command(action)
        .description(
          action === "show"
            ? "Show one question request"
            : 'Read {"answers":{"<header>":"<label or free text>"}} from stdin',
        )
        .argument("<agent>")
        .argument("<request>")
        .requiredOption("--workspace <id>", "Exact workspace ID"),
    ).action(
      withGlobalOptions(
        async (
          agentId: string,
          requestId: string,
          options: CommandOptions & { workspace: string },
        ) => {
          const workspaceId = options.workspace;
          const binding = { agentId, workspaceId, requestId };
          const target = { agentId, workspaceId, questionId: requestId };
          const answers =
            action === "answer"
              ? input.parse(JSON.parse(await text(process.stdin))).answers
              : undefined;
          const client = await connectToDaemon({ target: options.daemonTarget });
          try {
            if (answers) {
              await client.answerQuestion(target, answers);
              console.log(JSON.stringify({ ...binding, status: "answered" }));
            } else {
              const questions = await client.showQuestion(target);
              console.log(JSON.stringify({ ...binding, status: "pending", questions }));
            }
          } finally {
            await client.close();
          }
        },
      ),
    );
  }
  return command;
}
