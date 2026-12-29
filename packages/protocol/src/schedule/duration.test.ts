import { describe, expect, it } from "vitest";
import { parseDuration } from "./duration.js";

describe("parseDuration", () => {
  it.each([
    ["7d", 604_800_000],
    ["1d2h", 93_600_000],
    ["216h", 777_600_000],
    ["90", 90_000],
    ["1h13d", 1_126_800_000],
  ])("parses %j as %d milliseconds", (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it.each(["1h garbage", "", "-1h"])("rejects %j", (input) => {
    expect(() => parseDuration(input)).toThrow("Invalid duration format");
  });
});
