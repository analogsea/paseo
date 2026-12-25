import { AsyncLocalStorage, createHook } from "node:async_hooks";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  statSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import MarkdownIt from "markdown-it";
import { projectTimelineRows } from "../timeline-projection.js";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createProviderImageMaterializer,
  MAX_PROVIDER_IMAGE_BYTES,
  isProviderImageMarkdown,
  isProviderImageMessage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "./provider-image-output.js";

const HASH = "a".repeat(64);

// Materialized images live under the paseo home now, so without this every test
// run would read and delete the developer's real provider images.
const originalPaseoHome = process.env.PASEO_HOME;
let testHome: string | null = null;
let materializeProviderImage: typeof import("./provider-image-output.js").materializeProviderImage;

function useTempPaseoHome(): string {
  testHome = mkdtempSync(path.join(os.tmpdir(), "paseo-provider-images-"));
  process.env.PASEO_HOME = testHome;
  return testHome;
}

function attachmentsDir(): string {
  if (!testHome) {
    throw new Error("useTempPaseoHome() must run before reading the attachments dir.");
  }
  return path.join(testHome, "paseo-attachments");
}

async function renderImageMarkdown(imagePath: string): Promise<string> {
  const item = await renderProviderImageOutputAsAssistantMarkdown({ path: imagePath });
  if (!item || item.type !== "assistant_message") {
    throw new Error("Expected provider image output to render as assistant markdown.");
  }
  return item.text;
}

describe("isProviderImageMarkdown", () => {
  test("matches the markdown emitted for a materialized attachment", () => {
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments/${HASH}.png)`)).toBe(true);
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments-a1B2c3/${HASH}.png)`)).toBe(
      true,
    );
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments/user-1000/${HASH}.png)`)).toBe(
      true,
    );
    expect(isProviderImageMarkdown(`![shot](/var/folders/x/paseo-attachments/${HASH}.webp)`)).toBe(
      true,
    );
    // Windows: backslash path separators are doubled by escapeMarkdownImageSource.
    expect(
      isProviderImageMarkdown(
        `![Image](C:\\\\Users\\\\me\\\\AppData\\\\Local\\\\Temp\\\\paseo-attachments\\\\${HASH}.png)`,
      ),
    ).toBe(true);
  });

  test("emits Windows file paths as file URIs", async () => {
    const markdown = await renderImageMarkdown(
      `C:\\Users\\me\\AppData\\Local\\Temp\\paseo-attachments\\${HASH}.png`,
    );

    expect(markdown).toBe(
      `\n\n![Image](file:///C:/Users/me/AppData/Local/Temp/paseo-attachments/${HASH}.png)\n\n`,
    );
    expect(isProviderImageMarkdown(markdown)).toBe(true);
  });

  test("emits POSIX file paths with spaces as valid file URI markdown", async () => {
    const markdown = await renderImageMarkdown(
      "/home/user/Projects/Project With Spaces/screenshot.png",
    );

    expect(markdown).toBe(
      "\n\n![Image](file:///home/user/Projects/Project%20With%20Spaces/screenshot.png)\n\n",
    );
  });

  test("encodes URI-significant characters in POSIX file paths", async () => {
    const markdown = await renderImageMarkdown("/tmp/screenshot#1?draft.png");

    expect(markdown).toBe("\n\n![Image](file:///tmp/screenshot%231%3Fdraft.png)\n\n");
  });

  test.each([
    ["drive path", "C:\\foo\\bar.png", "file:///C:/foo/bar.png"],
    ["extended-length local drive path", "\\\\?\\C:\\foo\\bar.png", "file:///C:/foo/bar.png"],
    [
      "UNC backslash path",
      "\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
    [
      "UNC forward-slash path",
      "//wsl.localhost/Ubuntu/home/me/proj/shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
    [
      "extended UNC path",
      "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
    [
      "UNC file URI",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
  ])("formats %s in provider markdown output", async (_label, imagePath, expectedUri) => {
    expect(await renderImageMarkdown(imagePath)).toBe(`\n\n![Image](${expectedUri})\n\n`);
  });

  test.each([
    ["Win32 device pipe path", "\\\\.\\pipe\\foo"],
    ["Win32 forward-slash device pipe path", "//./pipe/foo"],
    ["Win32 volume device path", "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}"],
    ["Win32 globalroot device path", "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x.png"],
    ["malformed file URI without share", "file://host"],
    ["single-slash file URI", "file:/tmp/x.png"],
    ["device path in file URI", "file:///\\\\.\\pipe\\foo"],
  ])("omits %s in provider markdown output", async (_label, imagePath) => {
    expect(await renderProviderImageOutputAsAssistantMarkdown({ path: imagePath })).toEqual({
      type: "assistant_message",
      text: "Image output was omitted because it was not available as a file path or URL.",
    });
  });

  test("returns null when no path, url, or data is provided", async () => {
    expect(await renderProviderImageOutputAsAssistantMarkdown({})).toBeNull();
  });

  test("preserves local drive file URIs and HTTPS URLs in provider markdown output", async () => {
    expect(await renderImageMarkdown("file:///C:/foo/bar.png")).toBe(
      "\n\n![Image](file:///C:/foo/bar.png)\n\n",
    );
    expect(await renderImageMarkdown("file:///tmp/chart.png?v=1#preview")).toBe(
      "\n\n![Image](file:///tmp/chart.png)\n\n",
    );
    expect(await renderImageMarkdown("file:///tmp/screenshot%231%3Fdraft.png?v=2#preview")).toBe(
      "\n\n![Image](file:///tmp/screenshot%231%3Fdraft.png)\n\n",
    );
    expect(await renderImageMarkdown("\\\\?\\C:\\foo\\bar.png")).toBe(
      "\n\n![Image](file:///C:/foo/bar.png)\n\n",
    );
    expect(
      await renderProviderImageOutputAsAssistantMarkdown({ url: "https://example.com/a.png" }),
    ).toEqual({
      type: "assistant_message",
      text: "\n\n![Image](https://example.com/a.png)\n\n",
    });
  });

  test("rejects user-authored markdown that is not a materialized attachment", () => {
    // No content hash — a hand-written path, not something the writer produced.
    expect(isProviderImageMarkdown("![diagram](./paseo-attachments/notes.png)")).toBe(false);
    expect(isProviderImageMarkdown("![logo](https://example.com/logo.png)")).toBe(false);
    // Image markdown that does not start the text.
    expect(isProviderImageMarkdown("see the chart: ![chart](x.png)")).toBe(false);
  });
});

beforeEach(async () => {
  useTempPaseoHome();
  vi.resetModules();
  ({ materializeProviderImage } = await import("./provider-image-output.js"));
});

afterEach(() => {
  if (originalPaseoHome === undefined) {
    delete process.env.PASEO_HOME;
  } else {
    process.env.PASEO_HOME = originalPaseoHome;
  }
  if (testHome) {
    rmSync(testHome, { recursive: true, force: true });
    testHome = null;
  }
});

describe("materializeProviderImage", () => {
  test("recreates the private directory if the cached directory is removed", async () => {
    const first = await materializeProviderImage({
      data: "YWJjMTIz",
      mimeType: "image/png",
    });
    expect(existsSync(first.path)).toBe(true);

    rmSync(path.dirname(first.path), { recursive: true, force: true });

    const second = await materializeProviderImage({
      data: "ZGVmNDU2",
      mimeType: "image/png",
    });

    expect(existsSync(second.path)).toBe(true);
  });

  test("stores images in a stable directory under the paseo home", async () => {
    const result = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });

    // A fixed directory, not a per-process mkdtemp one — the old shape is what
    // let the OS reap these images out from under the app after ~3 days.
    expect(path.dirname(result.path)).toBe(attachmentsDir());
    expect(path.basename(path.dirname(result.path))).toBe("paseo-attachments");
    // Mode assertions live in the .posix suite: Windows ignores mkdir/writeFile
    // modes and reports 0o666, so asserting them here fails on that runner.
  });

  test("is idempotent for the same bytes across daemon restarts", async () => {
    const first = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });

    // Reload the module while retaining the files from the previous instance.
    vi.resetModules();
    const restarted = await import("./provider-image-output.js");
    const second = await restarted.materializeProviderImage({
      data: "YWJjMTIz",
      mimeType: "image/png",
    });

    expect(second.path).toBe(first.path);
    expect(readdirSync(attachmentsDir())).toHaveLength(1);
  });

  test("emits markdown that isProviderImageMarkdown still recognizes", async () => {
    const item = await renderProviderImageOutputAsAssistantMarkdown(
      { data: "YWJjMTIz", mimeType: "image/png" },
      { materialize: materializeProviderImage },
    );

    if (!item || item.type !== "assistant_message") {
      throw new Error("Expected provider image output to render as assistant markdown.");
    }
    expect(isProviderImageMarkdown(item.text)).toBe(true);
  });

  // The whole point of moving out of the temp dir is that nothing deletes these
  // behind the user's back. An age-based sweep would reintroduce that on a
  // longer fuse, because mtime cannot tell a referenced image from an abandoned
  // one and reading a transcript never touches the file.
  test("keeps images no matter how old they are", async () => {
    const image = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });
    const longAgoSeconds = Date.now() / 1000 - 365 * 24 * 60 * 60;
    utimesSync(image.path, longAgoSeconds, longAgoSeconds);

    // Reloading the module must not sweep images referenced by older transcripts.
    vi.resetModules();
    const restarted = await import("./provider-image-output.js");
    await restarted.materializeProviderImage({ data: "Z2hpNzg5", mimeType: "image/png" });

    expect(existsSync(image.path)).toBe(true);
  });
});

describe("provider image paragraph boundaries", () => {
  test.each(["", "\n"])("keeps image outputs separate from prose ending in %j", async (ending) => {
    const image = await renderProviderImageOutputAsAssistantMarkdown({
      url: "https://example.com/chart.png",
    });
    if (!image) throw new Error("Expected image output");
    const projected = projectTimelineRows({
      mode: "projected",
      rows: [
        {
          seq: 1,
          timestamp: "2026-10-16T15:08:23Z",
          item: { type: "assistant_message", text: `Before${ending}`, messageId: "commentary" },
        },
        { seq: 2, timestamp: "2026-10-16T15:08:24Z", item: image },
        {
          seq: 3,
          timestamp: "2026-10-16T15:08:25Z",
          item: { type: "assistant_message", text: "After" },
        },
      ],
    });
    expect(projected).toHaveLength(1);
    const item = projected[0]!.item;
    if (item.type !== "assistant_message") throw new Error("Expected assistant message");
    const paragraphs = new MarkdownIt()
      .parse(item.text, {})
      .filter((token) => token.type === "inline");
    expect(paragraphs.map((token) => token.content)).toEqual([
      "Before",
      "![Image](https://example.com/chart.png)",
      "After",
    ]);
  });
});

test("materialized image output retains paragraph boundaries and attachment recognition", async () => {
  const item = await renderProviderImageOutputAsAssistantMarkdown(
    { data: "YWJjMTIz", mimeType: "image/png" },
    { materialize: async () => ({ path: `/tmp/paseo-attachments/${HASH}.png` }) },
  );
  expect(item).toEqual({
    type: "assistant_message",
    text: `\n\n![Image](file:///tmp/paseo-attachments/${HASH}.png)\n\n`,
  });
  if (!item || item.type !== "assistant_message") throw new Error("Expected image output");
  expect(isProviderImageMarkdown(item.text)).toBe(true);
});

test("repeated content is reused without rewriting the attachment", async () => {
  const image = {
    data: Buffer.from("dedupe regression").toString("base64"),
    mimeType: "image/png",
  };
  const first = await materializeProviderImage(image);
  utimesSync(first.path, 946684800, 946684800);
  const before = statSync(first.path, { bigint: true });
  const second = await materializeProviderImage(image);
  expect(second.path).toBe(first.path);
  expect(statSync(second.path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
});

test("64 MiB materialization leaves the event loop responsive and preserves bytes", async () => {
  const bytes = Buffer.alloc(64 * 1024 * 1024, 37);
  const data = bytes.toString("base64");
  let loopAdvanced = false;
  const observedAtDirectoryCreation = vi.fn<(loopAdvanced: boolean) => void>();
  vi.resetModules();
  vi.doMock("node:fs/promises", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs/promises")>();
    return {
      ...fs,
      mkdir: (...args: Parameters<typeof fs.mkdir>) => {
        observedAtDirectoryCreation(loopAdvanced);
        return fs.mkdir(...args);
      },
    };
  });
  let probe: ReturnType<typeof setImmediate> | undefined;
  let file: string | undefined;
  try {
    const { materializeProviderImage: materialize } = await import("./provider-image-output.js");
    probe = setImmediate(() => {
      loopAdvanced = true;
    });
    const result = await materialize({ data, mimeType: "image/png" });
    file = result.path;
    expect(observedAtDirectoryCreation).toHaveBeenCalledExactlyOnceWith(true);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  } finally {
    vi.doUnmock("node:fs/promises");
    vi.resetModules();
    if (probe) clearImmediate(probe);
    if (file) rmSync(file, { force: true });
  }
});

test("preserves base64 decoding across whitespace and chunk boundaries", async () => {
  const bytes = Buffer.alloc(1024 * 1024, 123);
  const base64 = bytes.toString("base64");
  const data = base64.match(/.{1,77}/g)!.join("\n");
  const result = await materializeProviderImage({ data, mimeType: "image/png" });
  expect(readFileSync(result.path).equals(bytes)).toBe(true);
});

test("rejects oversized materialization before work and leaves the queue usable", async () => {
  const data = "A".repeat(Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4 + 260);
  await expect(materializeProviderImage({ data, mimeType: "image/png" })).rejects.toThrow(
    "exceeds",
  );
  const omitted = await renderProviderImageOutputAsAssistantMarkdown(
    { data, mimeType: "image/png" },
    { materialize: materializeProviderImage },
  );
  expect(omitted).toEqual({
    type: "assistant_message",
    text: "Image output was omitted because it was not available as a file path or URL.",
  });
  const image = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });
  expect(readFileSync(image.path).toString()).toBe("abc123");
});

test("simultaneous requests for the same content share the published file", async () => {
  const image = {
    data: Buffer.from("concurrent dedupe fixture").toString("base64"),
    mimeType: "image/png",
  };
  const results = await Promise.all([
    materializeProviderImage(image),
    materializeProviderImage(image),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(readFileSync(results[0].path).toString()).toBe("concurrent dedupe fixture");
});

test("a small image finishes before an earlier distinct 64 MiB image", async () => {
  const largeData = Buffer.alloc(64 * 1024 * 1024, 42).toString("base64");
  const smallData = Buffer.from("live image during large replay").toString("base64");
  const completionOrder: string[] = [];
  const large = materializeProviderImage({ data: largeData, mimeType: "image/png" }).then(
    (image) => {
      completionOrder.push("large");
      return image;
    },
  );
  const small = materializeProviderImage({ data: smallData, mimeType: "image/png" }).then(
    (image) => {
      completionOrder.push("small");
      return image;
    },
  );
  const images = await Promise.all([large, small]);
  for (const image of images) rmSync(image.path, { force: true });
  expect(completionOrder).toEqual(["small", "large"]);
});

test("publishing small distinct images stays within eight event-loop turns per image", async () => {
  const count = 20;
  const materializing = new AsyncLocalStorage<boolean>();
  let turn = 0;
  let lastActiveTurn = -1;
  let activeTurns = 0;
  const hook = createHook({
    before() {
      // A spinning immediate can tick many times while a filesystem worker is
      // still running. Count only turns that advance the materializations.
      if (materializing.getStore() && turn !== lastActiveTurn) {
        lastActiveTurn = turn;
        activeTurns++;
      }
    },
  });
  let probe = setImmediate(function tick() {
    turn++;
    probe = setImmediate(tick);
  });
  const images: string[] = [];
  hook.enable();
  try {
    await materializing.run(true, async () => {
      for (let index = 0; index < count; index++) {
        const data = Buffer.from(`small attachment ${index}`).toString("base64");
        const image = await materializeProviderImage({ data, mimeType: "image/png" });
        images.push(image.path);
      }
    });
  } finally {
    hook.disable();
    clearImmediate(probe);
    for (const image of images) rmSync(image, { force: true });
  }
  expect(activeTurns).toBeLessThanOrEqual(8 * count);
});

function concurrentDecodeInputs() {
  return Array.from({ length: 6 }, (_, index) => ({
    data: Buffer.alloc(8 * 1024 * 1024, index + 1).toString("base64"),
    mimeType: "image/png",
  }));
}

test("six concurrent 8 MiB images share the main-thread CPU budget", async () => {
  const inputs = concurrentDecodeInputs();
  let cpuMs = 0;
  const cpuAtYields: number[] = [];
  const materialize = createProviderImageMaterializer({
    now: () => cpuMs++,
    async yieldToEventLoop() {
      cpuAtYields.push(cpuMs);
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });
  const images = await Promise.all(inputs.map(materialize));
  for (const image of images) rmSync(image.path, { force: true });

  // Each clock pair charges one millisecond. All active decoders share every slice.
  expect(cpuAtYields.length).toBeGreaterThan(1);
  const boundaries = [0, ...cpuAtYields, cpuMs];
  for (let index = 1; index < boundaries.length; index++) {
    expect((boundaries[index]! - boundaries[index - 1]!) / 2).toBeLessThanOrEqual(10);
  }
});

test("concurrent image decoding stays below 50 ms of main-thread CPU per slice", async () => {
  const inputs = concurrentDecodeInputs();
  const threadCpuUsage: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage = Reflect.get(
    process,
    "threadCpuUsage",
  );
  let sample: { handle: ReturnType<typeof setImmediate>; started: NodeJS.CpuUsage } | undefined;
  let longestSliceUs = 0;
  function finishSample() {
    if (!sample) return;
    const { user, system } = threadCpuUsage(sample.started);
    longestSliceUs = Math.max(longestSliceUs, user + system);
    clearImmediate(sample.handle);
    sample = undefined;
  }

  const materialize = createProviderImageMaterializer({
    now() {
      // Only sample event-loop turns with decode work. The check phase includes
      // the CPU consumed by all decoders before the loop regains control.
      sample ??= { started: threadCpuUsage(), handle: setImmediate(finishSample) };
      return performance.now();
    },
  });
  let files: string[] = [];
  try {
    files = (await Promise.all(inputs.map(materialize))).map((image) => image.path);
    // Finish a trailing sample synchronously if decoding completed within its turn.
    finishSample();
    expect(longestSliceUs).toBeGreaterThan(0);
    expect(longestSliceUs).toBeLessThan(50_000);
  } finally {
    if (sample) clearImmediate(sample.handle);
    for (const file of files) rmSync(file, { force: true });
  }
});

test("a busy event loop does not spend the image decode budget", async () => {
  let cpuMs = 0;
  const yieldToEventLoop = vi.fn(async () => {});
  const materialize = createProviderImageMaterializer({
    now: () => cpuMs++,
    yieldToEventLoop,
  });
  const paths: string[] = [];
  try {
    for (let index = 0; index < 4; index++) {
      const data = Buffer.from("attachment on a busy loop " + index).toString("base64");
      const image = await materialize({ data, mimeType: "image/png" });
      paths.push(image.path);
      // Unrelated work exceeds one slice, while hashing and writing charge two ms per image.
      cpuMs += 20;
    }
    expect(yieldToEventLoop).not.toHaveBeenCalled();
  } finally {
    for (const file of paths) rmSync(file, { force: true });
  }
});

test("derives a deterministic messageId from toolCallId and imageIndex", async () => {
  const first = await renderProviderImageOutputAsAssistantMarkdown(
    { path: "/tmp/shots/tool-output.png" },
    { toolCallId: "call-123", imageIndex: 0 },
  );
  const second = await renderProviderImageOutputAsAssistantMarkdown(
    { path: "/tmp/shots/tool-output-2.png" },
    { toolCallId: "call-123", imageIndex: 1 },
  );
  const sameAgain = await renderProviderImageOutputAsAssistantMarkdown(
    { path: "/tmp/shots/tool-output.png" },
    { toolCallId: "call-123", imageIndex: 0 },
  );

  expect(first).toEqual({
    type: "assistant_message",
    messageId: "tool-image:call-123:0",
    text: "\n\n![Image](file:///tmp/shots/tool-output.png)\n\n",
  });
  expect(second).toEqual({
    type: "assistant_message",
    messageId: "tool-image:call-123:1",
    text: "\n\n![Image](file:///tmp/shots/tool-output-2.png)\n\n",
  });
  expect(sameAgain).toEqual(first);
});

describe("materializing from the original file", () => {
  const providerCopy = {
    data: Buffer.from("provider copy").toString("base64"),
    mimeType: "image/png",
  };
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  function writeOriginal(name: string, contents: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-original-image-"));
    dirs.push(dir);
    const originalPath = path.join(dir, name);
    writeFileSync(originalPath, contents);
    return originalPath;
  }

  test("snapshots an unchanged original instead of decoding the provider copy", async () => {
    const originalPath = writeOriginal("shot.png", "full resolution original");
    const result = await materializeProviderImage({
      ...providerCopy,
      originalPath,
      observedAt: new Date(Date.now() + 60_000),
    });
    writeFileSync(originalPath, "overwritten later");
    expect(path.dirname(result.path)).toBe(attachmentsDir());
    expect(readFileSync(result.path).toString()).toBe("full resolution original");
  });

  test.each([
    ["modified after it was observed", () => writeOriginal("shot.png", "original"), new Date(0)],
    ["not an image", () => writeOriginal("notes.txt", "original"), null],
    ["missing", () => path.join(path.dirname(writeOriginal("x.png", "")), "missing.png"), null],
    ["a relative path", () => "shot.png", null],
  ])(
    "falls back to the provider copy when the original is %s",
    async (_label, original, observedAt) => {
      const result = await materializeProviderImage({
        ...providerCopy,
        originalPath: original(),
        observedAt,
      });
      expect(readFileSync(result.path).toString()).toBe("provider copy");
    },
  );
});

test("tells rendered image output apart from answer text", async () => {
  const first = await renderImageMarkdown("/repo/a b.png");
  const second = await renderImageMarkdown("C:\\repo\\b).png");
  expect(isProviderImageMessage(first)).toBe(true);
  expect(isProviderImageMessage(first + second)).toBe(true);
  expect(isProviderImageMessage(`Here it is:${first}`)).toBe(false);
  expect(isProviderImageMessage("![inline](/repo/a.png)")).toBe(false);
});
