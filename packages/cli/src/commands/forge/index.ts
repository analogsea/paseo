import { Command, Option } from "commander";
import {
  ForgeSearchItemSchema,
  type ForgeSearchItem,
  type ForgeSearchResponse,
} from "@getpaseo/protocol/messages";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature, resolveCheckoutCwd } from "../git/run.js";
import { withOutput, type CommandOptions, type OutputSchema } from "../../output/index.js";

type Kind = "issue" | "pr" | "all";
interface Result {
  cwd: string;
  authState: ForgeSearchResponse["payload"]["authState"] | null;
  items: ForgeSearchItem[];
}
const schema: OutputSchema<Result> = {
  idField: "cwd",
  columns: [{ header: "RESULT", field: "cwd" }],
  renderHuman: (result) => {
    if (result.type !== "single") return "";
    const { authState, items } = result.data;
    if (!items.length) return `No matches (forge authentication: ${authState ?? "unknown"})`;
    return items.map((item) => `#${item.number} ${item.title}  ${item.url}`).join("\n");
  },
};

export async function runForgeSearch(
  query: string,
  options: CommandOptions & { workspace?: string; cwd?: string; kind?: Kind },
  connect: typeof connectToDaemon = connectToDaemon,
) {
  const client = await connect({ target: options.daemonTarget });
  try {
    const cwd = await resolveCheckoutCwd(client, options);
    requireFeature(client, "forgeSearch");
    const kinds: ("issue" | "change_request")[] = {
      issue: ["issue" as const],
      pr: ["change_request" as const],
      all: ["issue" as const, "change_request" as const],
    }[options.kind ?? "all"];
    const response = await client.searchForge({ cwd, query, kinds, limit: 50 });
    if (response.error) throw { code: "FORGE_SEARCH_FAILED", message: response.error };
    const items = response.items
      .map((raw) => ForgeSearchItemSchema.parse(raw))
      .filter((item) => kinds.includes(item.kind));
    return {
      type: "single" as const,
      data: { cwd, items, authState: response.authState ?? null },
      schema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function createForgeCommand(): Command {
  const forge = new Command("forge").description("Find forge issues and pull requests");
  addJsonAndDaemonHostOptions(
    forge.command("search [query]").description("Search composer context for a workspace"),
  )
    .allowExcessArguments(false)
    .option("--workspace <id>", "Target workspace ID")
    .option("--cwd <path>", "Checkout directory on the selected host")
    .addOption(
      new Option("--kind <kind>", "Search issue, pr, or both")
        .choices(["issue", "pr", "all"])
        .default("all"),
    )
    .action(
      withOutput<Result, [string | undefined]>(async (query, options) =>
        runForgeSearch(query ?? "", options),
      ),
    );
  return forge;
}
