import { describe, expect, it, vi } from "vitest";
import { runDesktopStartup, usesBundledDesktopRenderer } from "./desktop-startup";

describe("desktop renderer selection", () => {
  const nixAppRoot = "/nix/store/example-paseo-desktop/share/paseo-desktop/electron-app";

  it("uses the bundled renderer for the app directory launched by the Linux Nix wrapper", () => {
    expect(
      usesBundledDesktopRenderer({
        platform: "linux",
        isPackaged: false,
        appPath: nixAppRoot,
        nixAppRoot,
      }),
    ).toBe(true);
  });

  it.each([undefined, nixAppRoot])(
    "uses the development renderer for a checkout with Nix app root %s",
    (root) => {
      expect(
        usesBundledDesktopRenderer({
          platform: "linux",
          isPackaged: false,
          appPath: "/work/paseo/packages/desktop",
          nixAppRoot: root,
        }),
      ).toBe(false);
    },
  );

  it("uses the bundled renderer for packaged Electron apps", () => {
    expect(
      usesBundledDesktopRenderer({
        platform: "darwin",
        isPackaged: true,
        appPath: "/Applications/Paseo.app/Contents/Resources/app.asar",
        nixAppRoot: undefined,
      }),
    ).toBe(true);
  });
});

describe("desktop startup", () => {
  it("runs CLI passthrough before GUI login-shell env inheritance", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return true;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli"]);
  });

  it("keeps login-shell env inheritance on normal GUI startup", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return false;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli", "env", "gui"]);
  });

  it("does not route open-project launches through CLI passthrough", async () => {
    const runCliPassthroughIfRequested = vi.fn(async () => true);
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested,
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(runCliPassthroughIfRequested).not.toHaveBeenCalled();
    expect(calls).toEqual(["env", "gui"]);
  });
});
