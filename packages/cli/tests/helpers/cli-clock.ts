import { existsSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitForState } from "./wait-for.ts";

/** Advance time in the CLI process after observing the request or connection it is waiting on. */
export async function createCliClock(directory: string) {
  const root = await mkdtemp(join(directory, "cli-clock-"));
  const preload = join(root, "clock.cjs");
  const advance = join(root, "advance");
  const advanced = join(root, "advanced");
  await writeFile(
    preload,
    [
      'const { existsSync, readFileSync, watch, writeFileSync } = require("node:fs");',
      'const { mock } = require("node:test");',
      // A tsx launch has a wrapper process and the command process. Only the latter owns deadlines.
      'if (/[/\\\\]index\\.[jt]s$/.test(process.argv[1] ?? "")) {',
      '  mock.timers.enable({ apis: ["setTimeout"] });',
      "  let fired = false;",
      "  function applyAdvance() {",
      "    if (fired || !existsSync(" + JSON.stringify(advance) + ")) return;",
      "    fired = true;",
      "    watcher.close();",
      "    mock.timers.tick(Number(readFileSync(" + JSON.stringify(advance) + ', "utf8")));',
      "    writeFileSync(" + JSON.stringify(advanced) + ', "");',
      "  }",
      "  const watcher = watch(" + JSON.stringify(root) + ", applyAdvance);",
      '  watcher.once("error", () => watcher.close());',
      "  watcher.unref();",
      "  applyAdvance();",
      "}",
    ].join("\n"),
  );
  let advanceRequested = false;
  return {
    env: { NODE_OPTIONS: "--require " + JSON.stringify(preload) },
    advance: async (milliseconds: number) => {
      if (advanceRequested) throw new Error("This CLI clock can only be advanced once");
      advanceRequested = true;
      const request = join(root, "request");
      await writeFile(request, String(milliseconds), { flag: "wx" });
      await rename(request, advance);
      await waitForState(
        () => existsSync(advanced) || undefined,
        10_000,
        "CLI clock did not advance",
        25,
      );
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}
