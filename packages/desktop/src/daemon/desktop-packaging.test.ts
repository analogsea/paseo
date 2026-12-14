import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveDesktopInstallation } from "../features/nix-managed-install.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const requireFromTest = createRequire(import.meta.url);
const personalSigningPolicy = requireFromTest(
  join(packageRoot, "../../.github/scripts/release-mac-signing-policy.cjs"),
) as {
  personalCertificateSha1(): string;
  signPersonalRuntimeBundles(options: {
    appPath: string;
    pin: string;
    keychain: string;
    work: string;
    invoke(command: string, args: string[]): void;
  }): void;
};

function parseBooleanEntitlementKeys(plistPath: string): string[] {
  const xml = readFileSync(plistPath, "utf8");
  const keys: string[] = [];
  const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  for (const match of xml.matchAll(pattern)) {
    if (match[2] === "true") {
      keys.push(match[1]!);
    }
  }
  return keys.sort();
}

function convertFixtureEntitlements(xml: string): string {
  const pattern =
    /<key>([^<]+)<\/key>\s*(?:<(true|false)\/>|<array><string>([^<]+)<\/string><\/array>)/g;
  return JSON.stringify(
    Object.fromEntries(
      Array.from(xml.matchAll(pattern), ([, key, boolean, item]) => [
        key,
        boolean ? boolean === "true" : [item],
      ]),
    ),
  );
}

function writeExecutable(filePath: string, contents: string): void {
  writeFileSync(filePath, contents, "utf8");
  chmodSync(filePath, 0o755);
}

function createFakeMacBundle(options: {
  includePluginHelper: boolean;
  includeGenericHelper?: boolean;
}): {
  root: string;
  shimPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "paseo-cli-shim-test-"));
  const appPath = join(root, "Paseo.app");
  const contentsPath = join(appPath, "Contents");
  const resourcesPath = join(contentsPath, "Resources");
  const shimPath = join(resourcesPath, "bin", "paseo");
  const mainPath = join(contentsPath, "MacOS", "Paseo");
  const genericHelperPath = join(
    contentsPath,
    "Frameworks",
    "Paseo Helper.app",
    "Contents",
    "MacOS",
    "Paseo Helper",
  );
  const pluginHelperPath = join(
    contentsPath,
    "Frameworks",
    "Paseo Helper (Plugin).app",
    "Contents",
    "MacOS",
    "Paseo Helper (Plugin)",
  );

  mkdirSync(dirname(shimPath), { recursive: true });
  mkdirSync(dirname(mainPath), { recursive: true });
  copyFileSync(join(packageRoot, "bin", "paseo"), shimPath);
  chmodSync(shimPath, 0o755);

  writeExecutable(mainPath, "#!/bin/sh\necho main-executable\n");

  if (options.includeGenericHelper) {
    mkdirSync(dirname(genericHelperPath), { recursive: true });
    writeExecutable(genericHelperPath, "#!/bin/sh\necho generic-helper-executable\n");
  }

  if (options.includePluginHelper) {
    mkdirSync(dirname(pluginHelperPath), { recursive: true });
    writeExecutable(
      pluginHelperPath,
      [
        "#!/bin/sh",
        'printf "plugin-helper env=%s/%s cli=%s\\n" "$ELECTRON_RUN_AS_NODE" "$PASEO_NODE_ENV" "$PASEO_CLI"',
        'printf "args=%s\\n" "$*"',
        "",
      ].join("\n"),
    );
  }

  return { root, shimPath };
}

describe("desktop packaging", () => {
  it("uses an Electron runtime whose Squirrel handoff explicitly wakes ShipIt", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    const electronVersion = pkg.devDependencies?.electron ?? "0.0.0";
    const electronMajor = Number(electronVersion.split(".")[0]);

    expect(electronMajor).toBeGreaterThanOrEqual(44);
  });

  it("requires macOS 13 or newer in the packaged application", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain('minimumSystemVersion: "13.0.0"');
  });

  it("publishes Electron update feeds from the fork release owner", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("publish:\n  provider: github\n  owner: iExalt\n  repo: paseo");
  });

  it("formats the Nix marker as one valid resource file using the packaged values", () => {
    const nixPackage = readFileSync(
      join(packageRoot, "..", "..", "nix", "desktop-package.nix"),
      "utf8",
    );
    const format = nixPackage.match(
      /printf '([^']*)'\s*\\\s*"\$version" \$\{lib\.escapeShellArg buildVersion\} "\$out"/,
    )?.[1];
    expect(format).toBeDefined();

    const outputPath = `/nix/store/${"a".repeat(32)}-paseo-desktop-0.11.0`;
    const markerBytes = Buffer.from(
      execFileSync("printf", [format!, "0.11.0", "1.2.3.4", outputPath], { encoding: "utf8" }),
    );
    const resourcesPath = `${outputPath}/Applications/Paseo.app/Contents/Resources`;
    const cliPath = `${outputPath}/bin/paseo-nix-update`;
    const installation = resolveDesktopInstallation(resourcesPath, {
      readFileSync: () => markerBytes,
      realpathSync: (filePath) =>
        filePath === resolve(resourcesPath, "../../../..") ? outputPath : filePath,
      statSync: (filePath) => ({ isFile: () => filePath === cliPath }),
    });

    expect(installation).toMatchObject({
      mode: "nix",
      outputPath,
      marker: {
        schemaVersion: 1,
        managedBy: "nix",
        packageVersion: "0.11.0",
        buildVersion: "1.2.3.4",
        outputPath,
      },
    });
  });

  it("unpacks server zsh shell integration files for external shells", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain(
      "node_modules/@getpaseo/server/dist/server/terminal/shell-integration/**/*",
    );
    expect(config).not.toContain(
      "node_modules/@getpaseo/server/dist/src/terminal/shell-integration/**/*",
    );
  });

  it("excludes package debug/source files from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!**/*.map");
    expect(config).toContain("!node_modules/@getpaseo/*/src/**");
    expect(config).toContain("!node_modules/@getpaseo/**/*.test.*");
    expect(config).toContain("!node_modules/@getpaseo/**/*.spec.*");
  });

  it("excludes the bundled daemon web UI from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!node_modules/@getpaseo/server/dist/server/web-ui/**");
  });

  it("uses the server skill catalog without a duplicate desktop resource", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    const serverPackage = readFileSync(join(packageRoot, "..", "server", "package.json"), "utf8");
    const runtimeTrace = readFileSync(
      join(packageRoot, "..", "..", "scripts", "trace-daemon.mjs"),
      "utf8",
    );

    expect(config).not.toContain("from: ../../skills");
    expect(serverPackage).toContain("fs.rmSync('dist/server/skills',{recursive:true,force:true})");
    expect(serverPackage).toContain("fs.cpSync('../../skills','dist/server/skills'");
    expect(runtimeTrace).toContain('"packages/server/dist/server/skills/**"');
  });

  it("registers Paseo agent links with the operating system", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("name: Paseo agent link");
    expect(config).toContain("- paseo");
  });

  // electron-builder packs production dependencies declared in package.json into
  // app.asar. Runtime code in runtime-paths.ts and bin/paseo dynamically resolves
  // these workspace packages by string, so static analysis (TypeScript, Knip) cannot
  // see the link. If a runtime-required workspace dep is dropped from
  // dependencies, the build still succeeds but ships a broken bundle. This
  // assertion is the safety net.
  it("declares all workspace packages required at runtime", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const deps = pkg.dependencies ?? {};

    for (const required of ["@getpaseo/cli", "@getpaseo/server"]) {
      expect(deps[required], `${required} must be declared in dependencies`).toBe("*");
    }
  });

  it("launches the packaged macOS CLI through Helper (Plugin) instead of the main app or generic Helper", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: true,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8" });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`plugin-helper env=1/production cli=${bundle.shimPath}`);
      expect(result.stdout).toContain("node-entrypoint-runner.js");
      expect(result.stdout).toContain("node-script");
      expect(result.stdout).toContain("@getpaseo/cli/dist/index.js");
      expect(result.stdout).toContain("--version");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("fails packaged macOS CLI startup when Helper (Plugin) is missing", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: false,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Bundled Paseo Helper (Plugin) executable not found");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("scopes macOS disable-library-validation to Helper (Plugin) while keeping main app and other helpers library-validated", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    expect(config).toContain("hardenedRuntime: true");
    expect(config).toContain("sign: ./scripts/mac-sign.js");
    expect(config).toContain("entitlements: build/entitlements.mac.plist");
    expect(config).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");

    const appEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plist"),
    );
    const inheritEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.inherit.plist"),
    );
    const pluginEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plugin.plist"),
    );

    expect(appEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.device.audio-input",
    ]);
    expect(appEntitlements).not.toContain("com.apple.security.cs.disable-library-validation");
    expect(appEntitlements).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");

    expect(inheritEntitlements).toEqual(["com.apple.security.cs.allow-jit"]);
    expect(inheritEntitlements).not.toContain("com.apple.security.cs.disable-library-validation");
    expect(inheritEntitlements).not.toContain("com.apple.security.device.audio-input");

    expect(pluginEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
    ]);
    for (const key of pluginEntitlements) {
      expect(key).not.toMatch(/^com\.apple\.security\.(device|personal-information|automation)\./);
    }
  });

  it("overrides only Helper (Plugin) entitlements through the mac.sign entry point while preserving electron-builder defaults", async () => {
    interface MacSignOptions {
      app: string;
      platform: string;
      optionsForFile?: (filePath: string) => Record<string, unknown>;
    }

    const macSign = requireFromTest(join(packageRoot, "scripts", "mac-sign.js")) as {
      default: (opts: MacSignOptions) => Promise<void>;
      sign: (opts: MacSignOptions) => Promise<void>;
      PLUGIN_HELPER_ENTITLEMENTS_PATH: string;
      createMacSigner: (deps?: {
        signAsync?: (opts: MacSignOptions) => Promise<void>;
        sleep?: (ms: number) => Promise<void>;
        maxAttempts?: number;
        baseDelayMs?: number;
      }) => (opts: MacSignOptions) => Promise<void>;
    };

    expect(macSign.default).toBe(macSign.sign);

    const appPath = "/tmp/release/mac-arm64/Paseo.app";
    const appPlist = join(packageRoot, "build", "entitlements.mac.plist");
    const inheritPlist = join(packageRoot, "build", "entitlements.mac.inherit.plist");
    const loginHelperPlist = join(packageRoot, "build", "entitlements.mac.login.plist");

    const received: MacSignOptions[] = [];
    const sleeps: number[] = [];
    const signMacApp = macSign.createMacSigner({
      signAsync: async (opts) => {
        received.push(opts);
        if (received.length < 3) {
          throw new Error("The timestamp service is not available.");
        }
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      maxAttempts: 4,
      baseDelayMs: 100,
    });

    await signMacApp({
      app: appPath,
      platform: "darwin",
      optionsForFile: (filePath) => {
        let entitlements = inheritPlist;
        if (filePath === appPath) {
          entitlements = appPlist;
        } else if (filePath.includes("Library/LoginItems")) {
          entitlements = loginHelperPlist;
        }
        return {
          entitlements,
          hardenedRuntime: true,
          timestamp: "http://timestamp.apple.com/ts01",
          additionalArguments: ["--strict"],
        };
      },
    });

    expect(received).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);

    const forwarded = received[0]!;
    const forFile = (relativePath: string) =>
      forwarded.optionsForFile!(relativePath ? posix.join(appPath, relativePath) : appPath);

    expect(forFile("")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: appPlist,
    });

    expect(forFile("Contents/Frameworks/Paseo Helper (Plugin).app")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH,
    });
    expect(
      forFile("Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)")
        .entitlements,
    ).toBe(macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH);

    for (const libraryValidatedPath of [
      "Contents/Frameworks/Paseo Helper.app",
      "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
      "Contents/Frameworks/Paseo Helper (GPU).app",
      "Contents/Frameworks/Paseo Helper (GPU).app/Contents/MacOS/Paseo Helper (GPU)",
      "Contents/Frameworks/Paseo Helper (Renderer).app",
      "Contents/Frameworks/Paseo Helper (Renderer).app/Contents/MacOS/Paseo Helper (Renderer)",
      "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
      "Contents/Resources/app.asar.unpacked/Paseo Helper (Plugin).app/Contents/MacOS/fake",
    ]) {
      expect(forFile(libraryValidatedPath).entitlements, libraryValidatedPath).toBe(inheritPlist);
    }

    expect(forFile("Contents/Library/LoginItems/Paseo Login Helper.app").entitlements).toBe(
      loginHelperPlist,
    );

    const masReceived: MacSignOptions[] = [];
    const masOpts: MacSignOptions = { app: appPath, platform: "mas" };
    await macSign.createMacSigner({
      signAsync: async (opts) => {
        masReceived.push(opts);
      },
    })(masOpts);
    expect(masReceived).toEqual([masOpts]);
  });

  it("signs only the five runtime bundles with the pinned personal profile and seals the outer app last", () => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), "paseo-personal-signing-test-")));
    try {
      const appPath = join(work, "Paseo.app");
      const helpers = ["", " (GPU)", " (Renderer)", " (Plugin)"].map((suffix) =>
        join(appPath, "Contents", "Frameworks", `Paseo Helper${suffix}.app`),
      );
      for (const helper of helpers) mkdirSync(helper, { recursive: true });
      const pin = personalSigningPolicy.personalCertificateSha1();
      const keychain = join(work, "not-a-real-keychain");
      const calls: Array<{ command: string; args: string[] }> = [];
      const invoke = (command: string, args: string[]) => {
        calls.push({ command, args });
      };
      expect(() =>
        personalSigningPolicy.signPersonalRuntimeBundles({
          appPath,
          pin: "d".repeat(40),
          keychain,
          work,
          invoke,
        }),
      ).toThrow(/Expected the pinned personal macOS release certificate/);
      expect(calls).toEqual([]);

      personalSigningPolicy.signPersonalRuntimeBundles({ appPath, pin, keychain, work, invoke });

      const mainPlist = join(work, "personal-main.plist");
      const inheritPlist = join(work, "personal-inherit.plist");
      const pluginPlist = resolve(packageRoot, "build", "entitlements.mac.plugin.plist");
      const libraryException = "Add :com.apple.security.cs.disable-library-validation bool true";
      expect(calls.slice(0, 2)).toEqual(
        [mainPlist, inheritPlist].map((plist) => ({
          command: "/usr/libexec/PlistBuddy",
          args: ["-c", libraryException, plist],
        })),
      );
      const plists = [inheritPlist, inheritPlist, inheritPlist, pluginPlist, mainPlist];
      expect(calls.slice(2)).toEqual(
        [...helpers, appPath].map((bundle, index) => ({
          command: "/usr/bin/codesign",
          args: [
            "--force",
            "--keychain",
            keychain,
            "--sign",
            pin,
            "--timestamp=none",
            "--options",
            "runtime",
            "--entitlements",
            plists[index],
            bundle,
          ],
        })),
      );
      expect(parseBooleanEntitlementKeys(mainPlist)).toEqual([
        "com.apple.security.cs.allow-jit",
        "com.apple.security.device.audio-input",
      ]);
      expect(parseBooleanEntitlementKeys(inheritPlist)).toEqual([
        "com.apple.security.cs.allow-jit",
      ]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("verifies signed macOS entitlements and live ad-hoc addon dlopen behavior in packaged smoke", () => {
    const smoke = requireFromTest(join(packageRoot, "e2e", "packaged-app-smoke.js")) as {
      assertDarwinSigningAndLibraryValidation: (
        appPath: string,
        deps?: {
          platform?: NodeJS.Platform;
          arch?: string;
          pinnedPersonalCertificateSha1?: string;
          log?: (message: string) => void;
          spawnSync?: (
            command: string,
            args: string[],
            options?: Record<string, unknown>,
          ) => { status: number | null; stdout: string; stderr: string };
        },
      ) => void;
    };

    const root = mkdtempSync(join(tmpdir(), "paseo-darwin-smoke-test-"));
    try {
      const appPath = join(root, "Paseo.app");
      const pluginHelperExe = join(
        appPath,
        "Contents",
        "Frameworks",
        "Paseo Helper (Plugin).app",
        "Contents",
        "MacOS",
        "Paseo Helper (Plugin)",
      );
      const genericHelperExe = join(
        appPath,
        "Contents",
        "Frameworks",
        "Paseo Helper.app",
        "Contents",
        "MacOS",
        "Paseo Helper",
      );
      const bundledAddon = join(
        appPath,
        "Contents",
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@getpaseo",
        "server",
        "node_modules",
        "node-pty",
        "prebuilds",
        "darwin-arm64",
        "pty.node",
      );
      mkdirSync(dirname(pluginHelperExe), { recursive: true });
      mkdirSync(dirname(genericHelperExe), { recursive: true });
      mkdirSync(dirname(bundledAddon), { recursive: true });
      writeExecutable(pluginHelperExe, "#!/bin/sh\n");
      writeExecutable(genericHelperExe, "#!/bin/sh\n");
      writeFileSync(bundledAddon, "fake-mach-o");

      const entitlementsByPath = new Map<string, string>([
        [appPath, readFileSync(join(packageRoot, "build", "entitlements.mac.plist"), "utf8")],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper.app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper (GPU).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper (Renderer).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper (Plugin).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
        ],
      ]);

      const invocations: Array<{ command: string; args: string[] }> = [];
      const createFakeSpawn = (overrides?: {
        genericHelperResult?: { status: number; stdout: string; stderr: string };
        sipEnabled?: boolean;
        missingRuntimeFlagFor?: string;
        entitlementsOverride?: Map<string, string>;
        wrongCertificateFor?: string;
      }) => {
        const map = overrides?.entitlementsOverride ?? entitlementsByPath;
        const sipStatusLine = `System Integrity Protection status: ${overrides?.sipEnabled === false ? "disabled" : "enabled"}.\n`;
        const genericHelperResult = overrides?.genericHelperResult ?? {
          status: 1,
          stdout: "",
          stderr:
            "Error: dlopen(pty.node): code signature not valid for use in process: mapping process and mapped file (non-platform) have different Team IDs",
        };
        return (command: string, args: string[], options?: Record<string, unknown>) => {
          invocations.push({ command, args });
          if (command === "/usr/bin/plutil") {
            expect(args).toEqual(["-convert", "json", "-o", "-", "--", "-"]);
            expect(typeof options?.input).toBe("string");
            return {
              status: 0,
              stdout: convertFixtureEntitlements(String(options?.input)),
              stderr: "",
            };
          }
          if (command === "/usr/bin/codesign" && args[0] === "--verify") {
            if (args.at(-1) === overrides?.wrongCertificateFor) {
              return { status: 1, stdout: "", stderr: "certificate requirement failed" };
            }
            return { status: 0, stdout: "", stderr: "" };
          }
          if (command === "codesign") {
            if (args[0] === "-d" && args[1] === "-v") {
              const flags =
                overrides?.missingRuntimeFlagFor === args[2]
                  ? "flags=0x0(none)"
                  : "flags=0x10000(runtime)";
              return { status: 0, stdout: "", stderr: `CodeDirectory v=20500 size=100 ${flags}\n` };
            }
            if (args[0] === "-d" && args[1] === "--entitlements") {
              return { status: 0, stdout: map.get(args[3]!) ?? "", stderr: "" };
            }
            if (args[0] === "--force") {
              return { status: 0, stdout: "", stderr: "" };
            }
          }
          if (command === "csrutil") {
            return { status: 0, stdout: sipStatusLine, stderr: "" };
          }
          if (command === pluginHelperExe) {
            return { status: 0, stdout: "fork,open,process,resize\n", stderr: "" };
          }
          if (command === genericHelperExe) {
            return genericHelperResult;
          }
          return { status: 1, stdout: "", stderr: `Unexpected command: ${command}` };
        };
      };

      const addonLoadedResult = { status: 0, stdout: "fork,open,process,resize\n", stderr: "" };
      const certificateSha1 = personalSigningPolicy.personalCertificateSha1();
      const personalEntitlements = new Map(
        [...entitlementsByPath].map(([bundle, xml]) => [
          bundle,
          bundle.endsWith(" Helper (Plugin).app")
            ? xml
            : xml.replace(
                "</dict>",
                "<key>com.apple.security.cs.disable-library-validation</key><true/></dict>",
              ),
        ]),
      );
      const personalProfile = {
        platform: "darwin" as const,
        arch: "arm64",
        log: () => {},
        pinnedPersonalCertificateSha1: certificateSha1,
      };
      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        ...personalProfile,
        spawnSync: createFakeSpawn({
          entitlementsOverride: personalEntitlements,
          genericHelperResult: addonLoadedResult,
        }),
      });
      const verifyInvocations = invocations.filter(
        ({ command }) => command === "/usr/bin/codesign",
      );
      expect(verifyInvocations).toHaveLength(5);
      expect(verifyInvocations.map(({ args }) => args.at(-1)).sort()).toEqual(
        [...personalEntitlements.keys()].sort(),
      );
      for (const { args } of verifyInvocations) {
        expect(args).toContain(`-R=certificate leaf = H"${certificateSha1}"`);
      }

      const unexpectedEntitlements = new Map(personalEntitlements);
      unexpectedEntitlements.set(
        appPath,
        personalEntitlements
          .get(appPath)!
          .replace(
            "</dict>",
            "<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key><array><string>/tmp/fixture</string></array></dict>",
          ),
      );
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          ...personalProfile,
          spawnSync: createFakeSpawn({
            entitlementsOverride: unexpectedEntitlements,
            genericHelperResult: addonLoadedResult,
          }),
        }),
      ).toThrow(/Unexpected macOS entitlement value on Paseo\.app/);

      const gpuHelper = join(appPath, "Contents", "Frameworks", "Paseo Helper (GPU).app");
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          ...personalProfile,
          spawnSync: createFakeSpawn({
            entitlementsOverride: personalEntitlements,
            wrongCertificateFor: gpuHelper,
          }),
        }),
      ).toThrow(/Unexpected macOS signing identity on .* Helper \(GPU\)\.app/);

      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          ...personalProfile,
          pinnedPersonalCertificateSha1: "d".repeat(40),
          spawnSync: createFakeSpawn({ entitlementsOverride: personalEntitlements }),
        }),
      ).toThrow(/Expected the pinned personal macOS release certificate/);

      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          ...personalProfile,
          spawnSync: createFakeSpawn({ entitlementsOverride: personalEntitlements }),
        }),
      ).toThrow(/generic Helper to dlopen the ad-hoc-signed addon/);

      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({ entitlementsOverride: personalEntitlements }),
        }),
      ).toThrow(/Unexpected macOS entitlements on Paseo\.app/);

      invocations.length = 0;
      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: () => {},
        spawnSync: createFakeSpawn(),
      });

      expect(
        invocations.some((call) => call.command === "codesign" && call.args[0] === "--force"),
      ).toBe(true);
      expect(invocations.some((call) => call.command === pluginHelperExe)).toBe(true);
      expect(invocations.some((call) => call.command === genericHelperExe)).toBe(true);

      // When SIP is enabled, generic Helper must reject the ad-hoc-signed addon.
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            genericHelperResult: addonLoadedResult,
            sipEnabled: true,
          }),
        }),
      ).toThrow(/Expected generic Helper to reject ad-hoc-signed addon/);

      // When host SIP is disabled (e.g. GitHub Actions macOS runners), the smoke still passes
      // after confirming Hardened Runtime flags, per-bundle entitlements, and Helper (Plugin) dlopen.
      const sipDisabledLogs: string[] = [];
      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: (message) => sipDisabledLogs.push(message),
        spawnSync: createFakeSpawn({
          genericHelperResult: addonLoadedResult,
          sipEnabled: false,
        }),
      });
      expect(sipDisabledLogs.some((line) => line.includes("host SIP is disabled"))).toBe(true);

      // Even when SIP is disabled, an unrelated non-zero generic Helper failure must still fail smoke.
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            genericHelperResult: { status: 134, stdout: "", stderr: "Abort trap: 6" },
            sipEnabled: false,
          }),
        }),
      ).toThrow(/Expected generic Helper to reject ad-hoc-signed addon/);

      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            missingRuntimeFlagFor: join(appPath, "Contents", "Frameworks", "Paseo Helper.app"),
          }),
        }),
      ).toThrow(/Expected Hardened Runtime flag on Paseo Helper\.app/);

      const badEntitlements = new Map(entitlementsByPath);
      badEntitlements.set(
        appPath,
        readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
      );
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({ entitlementsOverride: badEntitlements }),
        }),
      ).toThrow(/Unexpected macOS entitlements on Paseo\.app/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("installs the Linux helper as root-owned 4755 regardless of root's namespace access", () => {
  const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
  expect(config).toContain("afterInstall: scripts/linux-sandbox/after-install.tpl");
  const installer = readFileSync(
    join(packageRoot, "scripts/linux-sandbox/after-install.tpl"),
    "utf8",
  );
  expect(installer).not.toContain("unshare");
  expect(installer).toContain("chown root:root '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).toContain("chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).not.toContain("chmod 0755");
});
