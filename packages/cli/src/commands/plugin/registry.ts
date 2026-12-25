import type { Command } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  PluginListingDetailSchema,
  PluginListingIndexSchema,
  PluginRegistryIdSchema,
  type PluginListing,
  type PluginListingDetail,
} from "@getpaseo/protocol/plugin-registry";
import type { z } from "zod";
import { connectToDaemon } from "../../utils/client.js";
import type { CommandOptions, ListResult, OutputSchema, SingleResult } from "../../output/index.js";

const listingSchema: OutputSchema<PluginListing> = {
  idField: "id",
  columns: [
    { header: "ID", field: "id" },
    { header: "NAME", field: "name" },
    { header: "DESCRIPTION", field: "description", width: 60 },
  ],
};
const detailSchema: OutputSchema<PluginListingDetail> = {
  idField: "id",
  columns: [],
  renderHuman: (result) => JSON.stringify(result.data, null, 2),
};

async function readRegistry<T>(
  options: CommandOptions,
  schema: z.ZodType<T>,
  read: (client: DaemonClient) => Promise<unknown>,
): Promise<T> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    if (client.getLastServerInfoMessage()?.features?.pluginRegistry !== true)
      throw { code: "UNSUPPORTED_HOST", message: "Update the host to browse plugins." };
    const parsed = schema.safeParse(await read(client));
    if (!parsed.success)
      throw { code: "INVALID_REGISTRY_RESPONSE", message: "The plugin gallery sent invalid data." };
    return parsed.data;
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runPluginSearchCommand(
  query: string | undefined,
  options: CommandOptions,
  _command: Command,
): Promise<ListResult<PluginListing>> {
  const { plugins } = await readRegistry(options, PluginListingIndexSchema, (client) =>
    client.listPluginRegistry(),
  );
  const terms = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return {
    type: "list",
    data: plugins.filter((plugin) => {
      const text = `${plugin.id} ${plugin.name} ${plugin.description}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    }),
    schema: listingSchema,
  };
}

export async function runPluginInfoCommand(
  id: string,
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<PluginListingDetail>> {
  if (!PluginRegistryIdSchema.safeParse(id).success)
    throw { code: "INVALID_ARGUMENT", message: `Use a gallery ID like owner/name: ${id}` };
  const data = await readRegistry(options, PluginListingDetailSchema, (client) =>
    client.getRegistryPlugin(id),
  );
  return { type: "single", data, schema: detailSchema };
}
