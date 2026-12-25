import { describe, expect, it, vi } from "vitest";
import type { DesktopDialogBridge, DesktopDialogOpenOptions } from "@/desktop/host";
import { normalizePickedImageAssets, pickImagesWithDesktopDialog } from "./image-attachment-picker";
import { normalizePickedImageAssets as normalizeNativePickedImageAssets } from "./image-attachment-picker.native";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d];

// Like Expo's FileHandle, reads settle later and fail once the handle is closed.
vi.mock("expo-file-system", () => ({
  File: class {
    open() {
      let closed = false;
      return {
        async readBytes(length: number) {
          await Promise.resolve();
          if (closed) {
            throw new Error("Unable to read from a file handle: 'file handle is closed'");
          }
          return new Uint8Array(PNG_SIGNATURE.slice(0, length));
        },
        close() {
          closed = true;
        },
      };
    }
  },
}));
vi.mock("expo-image-manipulator", () => ({ ImageManipulator: {}, SaveFormat: {} }));

function fakeDialogReturning(selection: string | string[] | null): {
  dialog: DesktopDialogBridge;
  recordedOptions: DesktopDialogOpenOptions[];
} {
  const recordedOptions: DesktopDialogOpenOptions[] = [];
  return {
    dialog: {
      open: async (options?: DesktopDialogOpenOptions) => {
        if (options) {
          recordedOptions.push(options);
        }
        return selection;
      },
    },
    recordedOptions,
  };
}

describe("image-attachment-picker", () => {
  it("normalizes a picked File into a blob source", async () => {
    const file = new File(["hello"], "picked.png", { type: "image/png" });

    const result = await normalizePickedImageAssets([
      {
        uri: "blob:test",
        mimeType: "image/png",
        fileName: null,
        file,
      },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.source.kind).toBe("blob");
    expect(result[0]?.fileName).toBe("picked.png");
    expect(result[0]?.mimeType).toBe("image/png");
  });

  it("derives the type of a type-less picked File from its name", async () => {
    const file = new File(["image"], "picked.png");

    const result = await normalizePickedImageAssets([
      {
        uri: "blob:test",
        mimeType: null,
        fileName: null,
        file,
      },
    ]);

    expect(result).toEqual([
      {
        source: { kind: "blob", blob: file },
        mimeType: "image/png",
        fileName: "picked.png",
      },
    ]);
  });

  it("keeps filesystem picker results as file uris", async () => {
    const result = await normalizePickedImageAssets([
      {
        uri: "file:///tmp/picked.png",
        mimeType: "image/png",
        fileName: "picked.png",
      },
    ]);

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///tmp/picked.png" },
        mimeType: "image/png",
        fileName: "picked.png",
      },
    ]);
  });

  it("converts data urls into blob sources when no file path exists", async () => {
    const result = await normalizePickedImageAssets([
      {
        uri: "data:image/png;base64,AAEC",
        mimeType: "image/png",
        fileName: "inline.png",
      },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.source.kind).toBe("blob");
    expect(result[0]?.fileName).toBe("inline.png");
    expect(result[0]?.mimeType).toBe("image/png");
  });

  it("uses the desktop dialog api when available", async () => {
    const { dialog, recordedOptions } = fakeDialogReturning(["/tmp/one.png", "/tmp/two.jpg"]);

    const result = await pickImagesWithDesktopDialog(dialog);

    expect(recordedOptions).toHaveLength(1);
    expect(recordedOptions[0]).toMatchObject({
      multiple: true,
      directory: false,
      title: "Attach images",
    });
    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "/tmp/one.png" },
        mimeType: "image/png",
        fileName: "one.png",
      },
      {
        source: { kind: "file_uri", uri: "/tmp/two.jpg" },
        mimeType: "image/jpeg",
        fileName: "two.jpg",
      },
    ]);
  });

  it("throws when desktop dialog API is not available", async () => {
    await expect(pickImagesWithDesktopDialog(null)).rejects.toThrow(
      "Desktop dialog API is not available.",
    );
    await expect(pickImagesWithDesktopDialog({})).rejects.toThrow(
      "Desktop dialog API is not available.",
    );
  });

  it("reads the native file header before closing its handle", async () => {
    const result = await normalizeNativePickedImageAssets([
      { uri: "file:///cache/picked.jpeg", mimeType: "image/jpeg", fileName: "picked.jpeg" },
    ]);

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/picked.jpeg" },
        mimeType: "image/png",
        fileName: "picked.png",
      },
    ]);
  });
});
