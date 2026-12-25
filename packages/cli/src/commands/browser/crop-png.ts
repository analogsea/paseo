import { crc32, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Bytes per pixel of the 8-bit color types: gray, RGB, gray with alpha, RGBA. */
const PIXEL_BYTES = new Map([
  [0, 1],
  [2, 3],
  [4, 2],
  [6, 4],
]);

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const frame = Buffer.alloc(body.length + 8);
  frame.writeUInt32BE(data.length, 0);
  body.copy(frame, 4);
  frame.writeUInt32BE(crc32(body), body.length + 4);
  return frame;
}

function predictor(filter: number, left: number, up: number, corner: number): number {
  if (filter === 0) return 0;
  if (filter === 1) return left;
  if (filter === 2) return up;
  if (filter === 3) return (left + up) >> 1;
  if (filter !== 4) throw new Error(`Unsupported PNG filter ${filter}`);
  const estimate = left + up - corner;
  const [a, b, c] = [left, up, corner].map((value) => Math.abs(estimate - value)) as [
    number,
    number,
    number,
  ];
  if (a <= b && a <= c) return left;
  return b <= c ? up : corner;
}

/** Reads the 8-bit, non-interlaced PNG that browser screenshots use. `raw` still has row filters. */
function readPng(png: Buffer) {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error("The screenshot is not a PNG");
  let header: Buffer | undefined;
  let ended = false;
  const compressed: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length;) {
    const length = png.readUInt32BE(at);
    if (at + length + 12 > png.length) throw new Error("The screenshot PNG is truncated");
    if (crc32(png.subarray(at + 4, at + 8 + length)) !== png.readUInt32BE(at + 8 + length))
      throw new Error("The screenshot PNG is corrupted");
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") header = data;
    if (type === "IDAT") compressed.push(data);
    if (type === "IEND") ended = true;
    at += length + 12;
  }
  if (!ended) throw new Error("The screenshot PNG is truncated");
  const pixelBytes = header?.length === 13 && PIXEL_BYTES.get(header.readUInt8(9));
  // After the bit depth and color type: default compression, default filtering, no interlacing.
  if (!header || !pixelBytes || header.readUInt8(8) !== 8 || header.readUIntBE(10, 3) !== 0)
    throw new Error("Unsupported screenshot PNG format");
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const stride = width * pixelBytes;
  const raw = inflateSync(Buffer.concat(compressed));
  if (raw.length < (stride + 1) * height) throw new Error("The screenshot PNG is truncated");
  return { header, pixelBytes, width, height, stride, raw };
}

/** `rect` is in image pixels. */
export function cropPng(png: Buffer, rect: PixelRect): Buffer {
  const { header, pixelBytes, width, height, stride, raw } = readPng(png);
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  if (
    !Object.values(rect).every(Number.isInteger) ||
    Math.min(rect.x, rect.y, rect.width - 1, rect.height - 1) < 0 ||
    right > width ||
    bottom > height
  )
    throw new Error("The crop is outside the screenshot");

  const rows: Buffer[] = [];
  let above = Buffer.alloc(stride);
  for (let y = 0; y < bottom; y++) {
    const start = y * (stride + 1);
    const filter = raw.readUInt8(start);
    const row = Buffer.from(raw.subarray(start + 1, start + 1 + stride));
    for (let i = 0; i < stride; i++) {
      const left = i >= pixelBytes ? row[i - pixelBytes]! : 0;
      const corner = i >= pixelBytes ? above[i - pixelBytes]! : 0;
      row[i] = (row[i]! + predictor(filter, left, above[i]!, corner)) & 0xff;
    }
    if (y >= rect.y)
      rows.push(Buffer.from([0]), row.subarray(rect.x * pixelBytes, right * pixelBytes));
    above = row;
  }
  const croppedHeader = Buffer.from(header);
  croppedHeader.writeUInt32BE(rect.width, 0);
  croppedHeader.writeUInt32BE(rect.height, 4);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", croppedHeader),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
