import { crc32, deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { cropPng } from "./crop-png.js";

function chunk(type: string, data: Buffer): Buffer {
  const frame = Buffer.alloc(data.length + 12);
  frame.writeUInt32BE(data.length, 0);
  frame.write(type, 4, "latin1");
  data.copy(frame, 8);
  frame.writeUInt32BE(crc32(frame.subarray(4, 8 + data.length)), 8 + data.length);
  return frame;
}

/** Encodes RGB rows, giving each row a different PNG filter. */
function encode(pixels: number[][], colorType = 2, bitDepth = 8): Buffer {
  const stride = pixels[0]!.length;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(stride / 3, 0);
  header.writeUInt32BE(pixels.length, 4);
  header.writeUInt8(bitDepth, 8);
  header.writeUInt8(colorType, 9);
  const at = (y: number, i: number) => (y < 0 || i < 0 ? 0 : pixels[y]![i]!);
  const rows = pixels.map((row, y) => {
    const filter = y % 5;
    return [
      filter,
      ...row.map((value, i) => {
        const [left, up, corner] = [at(y, i - 3), at(y - 1, i), at(y - 1, i - 3)] as const;
        const nearest = [left, up, corner].toSorted(
          (a, b) => Math.abs(left + up - corner - a) - Math.abs(left + up - corner - b),
        )[0]!;
        const guess = [0, left, up, (left + up) >> 1, nearest][filter]!;
        return (value - guess) & 0xff;
      }),
    ];
  });
  const data = deflateSync(Buffer.from(rows.flat()));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    // Split data checks that every IDAT chunk is read.
    chunk("IDAT", data.subarray(0, 20)),
    chunk("IDAT", data.subarray(20)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Reads back the unfiltered rows that cropPng writes. */
function decode(png: Buffer): number[][] {
  const length = png.readUInt32BE(33);
  expect(png.toString("latin1", 37, 41)).toBe("IDAT");
  const width = png.readUInt32BE(16);
  const raw = inflateSync(png.subarray(41, 41 + length));
  return Array.from({ length: png.readUInt32BE(20) }, (_, y) => [
    ...raw.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1)),
  ]);
}

const pixels = Array.from({ length: 10 }, (_, y) =>
  Array.from({ length: 24 }, (__, i) => (y * 53 + i * i * 7 + (y ^ i) * 11) & 0xff),
);

describe("cropPng", () => {
  it("returns the exact pixels under every row filter", () => {
    const cropped = cropPng(encode(pixels), { x: 2, y: 3, width: 4, height: 7 });
    expect(decode(cropped)).toEqual(pixels.slice(3, 10).map((row) => row.slice(6, 18)));
  });

  it("rejects images it cannot read", () => {
    const rect = { x: 0, y: 0, width: 1, height: 1 };
    expect(() => cropPng(Buffer.from("not a png"), rect)).toThrow("not a PNG");
    expect(() => cropPng(encode(pixels, 3), rect)).toThrow("Unsupported");
    expect(() => cropPng(encode(pixels, 2, 16), rect)).toThrow("Unsupported");
    expect(() => cropPng(encode(pixels).subarray(0, 60), rect)).toThrow("truncated");
    expect(() => cropPng(encode(pixels).subarray(0, -12), rect)).toThrow("truncated");
    expect(() => cropPng(encode(pixels), { ...rect, width: 9 })).toThrow("outside");
    expect(() => cropPng(encode(pixels), { ...rect, x: -1 })).toThrow("outside");
    expect(() => cropPng(encode(pixels), { ...rect, height: 0 })).toThrow("outside");
    const corrupted = encode(pixels);
    corrupted.writeUInt8(9, 19);
    expect(() => cropPng(corrupted, rect)).toThrow("corrupted");
  });
});
