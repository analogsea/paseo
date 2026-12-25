import { highlightCode, type HighlightToken } from "@getpaseo/highlight";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSourceLines } from "./source-lines";

const large = Array.from({ length: 14000 }, (_, i) => `export const item${i} = ${i};`).join("\n");

/** Collects every report until `count` have arrived. */
function build(
  input: { presentation: "highlighted" | "plain"; content?: string; firstLines?: number },
  count = 1,
) {
  return new Promise<HighlightToken[][][]>((resolve) => {
    const reports: HighlightToken[][][] = [];
    buildSourceLines(
      {
        content: input.content ?? large,
        filename: "large.ts",
        presentation: input.presentation,
        firstLines: input.firstLines ?? 0,
      },
      (lines) => {
        reports.push(lines);
        if (reports.length === count) resolve(reports);
      },
    );
  });
}

describe("buildSourceLines", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    // Consume a slice budget on every check so a slow host cannot change the slice count.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 12));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("reports the first lines, then the whole file, leaving the thread free between slices", async () => {
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 1);
    const reports = build({ presentation: "highlighted", firstLines: 300 }, 2).then((lines) => ({
      lines,
      ticksBetweenSlices: ticks,
    }));
    await vi.advanceTimersByTimeAsync(1_000);
    const {
      lines: [first, whole],
      ticksBetweenSlices,
    } = await reports;
    clearInterval(ticker);

    const highlighted = highlightCode(large, "large.ts");
    expect(first.slice(0, 300)).toEqual(highlighted.slice(0, 300));
    expect(first[300]).toEqual([{ text: "export const item300 = 300;", style: null }]);
    expect(whole).toEqual(highlighted);
    expect(ticksBetweenSlices).toBeGreaterThan(1);
  });

  it("splits plain lines without highlighting them", async () => {
    const reports = build({ presentation: "plain", content: "const a = 1;\n\nb" });
    vi.runAllTimers();
    expect(await reports).toEqual([
      [
        [{ text: "const a = 1;", style: null }],
        [{ text: "", style: null }],
        [{ text: "b", style: null }],
      ],
    ]);
  });

  it("never reports lines once cancelled", () => {
    let reported = false;
    const cancel = buildSourceLines(
      { content: large, filename: "large.ts", presentation: "highlighted", firstLines: 0 },
      () => {
        reported = true;
      },
    );
    vi.advanceTimersToNextTimer();
    cancel();
    vi.runAllTimers();

    expect(reported).toBe(false);
  });
});
