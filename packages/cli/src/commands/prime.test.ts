import { describe, expect, it } from "vitest";
import { createPrimeCommand } from "./prime.js";

function primeText(...args: string[]): string {
  let text = "";
  const command = createPrimeCommand();
  command.configureOutput({ writeOut: (chunk) => (text += chunk) });
  command.parse(args, { from: "user" });
  return text;
}

describe("prime", () => {
  it("teaches launchers to place workers explicitly and answer their questions", () => {
    const text = primeText();
    expect(text).toContain("detached in a different or new workspace");
    expect(text).toContain("Use --relationship to override");
    expect(text).toContain("--project <id> --no-background");
    expect(text).toContain("agent detach <id>");
    expect(text).toContain(
      'permit allow <agent> <req_id> --input \'{"answers":{"Question 1":"chosen label or free text"}}\'',
    );
    expect(text).toContain("using its header or ID");
  });

  it.each([
    ["files", "file ls/cat"],
    ["profiles", "profile add"],
    ["config", "daemon config get"],
    ["spend", "usage spend"],
    ["discovery", "agent import --list"],
    ["checkout", "git and pr commands"],
  ])("prints %s only when requested", (topic, guidance) => {
    expect(primeText()).not.toContain(guidance);
    expect(primeText(topic)).toContain(guidance);
    expect(primeText(topic)).not.toContain("Managed sessions:");
  });
});
