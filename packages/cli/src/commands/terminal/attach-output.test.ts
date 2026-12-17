import { describe, expect, it } from "vitest";
import { AttachOutput } from "./attach-output.js";

function acrossByteBoundaries(input: string): string {
  const filter = new AttachOutput();
  return Array.from(Buffer.from(input), (byte) => filter.write(Uint8Array.of(byte))).join("");
}

describe("attached terminal output", () => {
  it("preserves split UTF-8 and supported ANSI display, screen and keyboard modes", () => {
    const input = "\x1b[?1049h\x1b[?1;2004h\x1b[32m界🙂\x1b[0m\r\n\x1b[6 q";
    expect(acrossByteBoundaries(input)).toBe(input);
  });

  it("blocks split clipboard, notification, query and window control sequences", () => {
    const input =
      "a\x1b]52;c;Y2xpcGJvYXJk\x07" +
      "b\x1b]52;c;?\x1b\\" +
      "c\u009d52;c;abc\u009c" +
      "d\x1b[6n\x1b[c\x1b[?2004$p\x1b[18t\x1b[8;100;100t\x1b[5;1;1;2;2T" +
      "e\x1bP+q\x07still-private\x1b\\\x1b_host\x1b\\" +
      "f\x1b[?1;3h\x1b[?u\x1b[=1u\x1b[>1u\x1b[?9001h\x1b[>0q";
    expect(acrossByteBoundaries(input)).toBe("abcdef");
  });

  it("resynchronizes at a fresh escape without exposing the abandoned string", () => {
    expect(acrossByteBoundaries("before\x1b]52;c;truncated\x1b[31mvisible\r\nnext")).toBe(
      "before\x1b[31mvisible\r\nnext",
    );
    expect(acrossByteBoundaries("a\x1b]52;c;truncated\x1b]52;c;hidden\x07b")).toBe("ab");
  });

  it("resets an incomplete control string when a fresh replay begins", () => {
    const filter = new AttachOutput();
    expect(filter.write(Buffer.from("\x1b]52;c;truncated"))).toBe("");
    filter.reset();
    expect(filter.write(Buffer.from("restored"))).toBe("restored");
  });

  it("does not reinterpret an overlong or truncated escape as text or a query", () => {
    expect(acrossByteBoundaries("a\x1b[" + "1".repeat(500) + "mb\x1b]52;c;truncated")).toBe("ab");
  });
});
