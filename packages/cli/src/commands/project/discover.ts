import type { ProjectSuggestion } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import type { CommandOptions, ListResult, OutputSchema } from "../../output/index.js";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature } from "../git/run.js";

const schema: OutputSchema<ProjectSuggestion> = {
  idField: "rootPath",
  columns: [
    { header: "PROJECT", field: "displayName", width: 25 },
    { header: "PATH", field: "rootPath", width: 50 },
    { header: "SESSIONS", field: "sessionCount", width: 10 },
    { header: "PROVIDERS", field: (row) => row.providerIds.join(", "), width: 20 },
  ],
};

export async function runDiscoverCommand(
  options: CommandOptions & { provider?: string },
  _command: Command,
): Promise<ListResult<ProjectSuggestion>> {
  const provider = options.provider?.trim();
  if (options.provider !== undefined && !provider) {
    throw { code: "INVALID_OPTIONS", message: "--provider requires a provider ID" };
  }
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(projectSuggestions): added in v0.14.1, remove gate after 2027-05-01.
    requireFeature(client, "projectSuggestions");
    const { suggestions, providerErrors } = await client.listProjectSuggestions(
      provider ? { providers: [provider] } : undefined,
    );
    for (const { provider: failedProvider } of providerErrors) {
      console.error(`Project suggestions are unavailable from ${failedProvider}.`);
    }
    return { type: "list", data: suggestions, schema };
  } finally {
    await client.close().catch(() => undefined);
  }
}
