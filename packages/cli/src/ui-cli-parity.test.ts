import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { createCli } from "./cli.js";

function describeCommands(command: Command, parents: string[] = []): string[] {
  const current = [...parents, command.name()];
  // Keep one readable line per command. Compare spellings and arity, excluding help text.
  const args = command.registeredArguments.map((arg) => {
    const name = arg.name() + (arg.variadic ? "..." : "");
    return arg.required ? `<${name}>` : `[${name}]`;
  });
  const options = command.options
    .map((option) => option.flags)
    .filter((flags) => parents.length === 0 || !commonOutputOptions.has(flags))
    .sort();
  const aliases = command
    .aliases()
    .sort()
    .map((alias) => `[alias: ${alias}]`);
  return [
    [...current, ...aliases, ...args, ...options].join(" "),
    ...command.commands.flatMap((child) => describeCommands(child, current)),
  ];
}

const commonOutputOptions = new Set([
  "-o, --format <format>",
  "--json",
  "-q, --quiet",
  "--no-headers",
  "--no-color",
  "--host <host>",
  "--home <path>",
]);

describe("UI and CLI parity inventory", () => {
  it("flags command registration and option drift for audit review", async () => {
    const cli = await createCli();
    expect(describeCommands(cli).sort().join("\n")).toMatchSnapshot();
  }, 15_000);

  it("retains the audited actions and keeps their static coverage separate from test results", () => {
    const audit = readFileSync(new URL("../../../docs/ui-cli-parity.md", import.meta.url), "utf8");
    const rows = [
      ...audit.matchAll(/^\| *([a-z]+-\d+) *\|([^|\n]+)\|([^|\n]+)\|([^|\n]+)\|([^|\n]+)\|$/gm),
    ];
    expect(rows).toHaveLength(87);
    expect(new Set(rows.map((row) => row[1])).size).toBe(rows.length);
    expect(new Set(rows.map((row) => row[3].trim()))).toEqual(
      new Set(["Covered", "Partial", "Missing", "Guard", "Local", "Local, sensitive"]),
    );
  });
});
