import type { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPluginInfoCommand, runPluginSearchCommand } from "./registry.js";

const listing = (id: string, name: string, description: string) => ({
  id,
  name,
  description,
  categories: [],
  author: { github: "acme" },
  repository: { url: "https://github.com/acme/plugins" },
  artifact: { kind: "git" },
  media: [],
  submittedAt: "2026-01-01T00:00:00.000Z",
  reviewedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  publishedAt: "2026-01-01T00:00:00.000Z",
});
const review = listing("acme/review", "Review helper", "Checks pull requests");
const clock = listing("acme/clock", "Clock", "Shows time");
const features = { pluginRegistry: true };
const client = {
  getLastServerInfoMessage: () => ({ features }),
  listPluginRegistry: vi.fn(async () => ({
    schemaVersion: 1,
    registry: { name: "Fixture", url: "https://plugins.example.com" },
    categories: [],
    plugins: [review, clock],
    featured: [],
    generatedAt: "2026-01-01T00:00:00.000Z",
  })),
  getRegistryPlugin: vi.fn(async (id: string) => ({ ...review, id, readme: "# Review" })),
  close: vi.fn(async () => undefined),
};
vi.mock("../../utils/client.js", () => ({ connectToDaemon: vi.fn(async () => client) }));

const options = { daemonTarget: { kind: "endpoint" as const, host: "devbox:6767" } };
const command = {} as Command;

describe("plugin gallery", () => {
  beforeEach(() => {
    features.pluginRegistry = true;
    client.close.mockClear();
  });

  it.each([
    [undefined, ["acme/review", "acme/clock"]],
    ["PULL review", ["acme/review"]],
    ["acme", ["acme/review", "acme/clock"]],
    ["nothing", []],
  ])("searches for %s", async (query, ids) => {
    const { data } = await runPluginSearchCommand(query, options, command);
    expect(data.map((plugin) => plugin.id)).toEqual(ids);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("shows one listing", async () => {
    const { data } = await runPluginInfoCommand("acme/review", options, command);
    expect(data).toMatchObject({ id: "acme/review", readme: "# Review" });
  });

  it("rejects an ID that is not from the gallery", async () => {
    await expect(runPluginInfoCommand("review", options, command)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("reports a gallery response it cannot read", async () => {
    client.listPluginRegistry.mockResolvedValueOnce({} as never);
    await expect(runPluginSearchCommand(undefined, options, command)).rejects.toMatchObject({
      code: "INVALID_REGISTRY_RESPONSE",
    });
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("asks for a host update when the host cannot browse", async () => {
    features.pluginRegistry = false;
    await expect(runPluginSearchCommand(undefined, options, command)).rejects.toMatchObject({
      code: "UNSUPPORTED_HOST",
    });
    expect(client.close).toHaveBeenCalledOnce();
  });
});
