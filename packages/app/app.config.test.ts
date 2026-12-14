import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Load the copies the Expo CLI uses for prebuild, not older hoisted ones.
const requireFromExpo = createRequire(require.resolve("expo/package.json"));
const requireFromExpoCli = createRequire(requireFromExpo.resolve("@expo/cli/package.json"));
const { getPrebuildConfigAsync } = requireFromExpoCli("@expo/prebuild-config");
const { compileModsAsync } = requireFromExpoCli("@expo/config-plugins");

interface ManifestEntry {
  $: Record<string, string>;
}

const originalFdroidFlag = process.env.PASEO_FDROID_BUILD;

async function resolveAndroidMods() {
  const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
  await compileModsAsync(exp, {
    projectRoot: __dirname,
    introspect: true,
    platforms: ["android"],
    assertMissingModProviders: false,
  });
  return exp._internal.modResults.android;
}

interface StyleItem {
  $: { name: string };
  _: string;
}

interface StyleGroup {
  $: { name: string };
  item?: StyleItem[];
}

async function resolveAndroidAppThemeItems(): Promise<Record<string, string>> {
  const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
  await compileModsAsync(exp, {
    projectRoot: __dirname,
    introspect: true,
    platforms: ["android"],
    assertMissingModProviders: false,
  });
  const styles: StyleGroup[] = exp._internal.modResults.android.styles.resources.style;
  const appTheme = styles.find((style) => style.$.name === "AppTheme");
  return Object.fromEntries((appTheme?.item ?? []).map((item) => [item.$.name, item._]));
}

describe("Android app config", () => {
  afterEach(() => {
    if (originalFdroidFlag === undefined) {
      delete process.env.PASEO_FDROID_BUILD;
    } else {
      process.env.PASEO_FDROID_BUILD = originalFdroidFlag;
    }
  });

  it.each([
    ["Google Play", "0"],
    ["F-Droid", "1"],
  ])(
    "%s build installs on devices without a camera",
    async (_build, fdroidFlag) => {
      process.env.PASEO_FDROID_BUILD = fdroidFlag;
      const manifest = (await resolveAndroidMods()).manifest.manifest;
      const permissions = (manifest["uses-permission"] ?? []).map(
        (entry: ManifestEntry) => entry.$["android:name"],
      );
      const features = (manifest["uses-feature"] ?? []).map((entry: ManifestEntry) => entry.$);

      expect(permissions).toContain("android.permission.CAMERA");
      expect(features).toEqual(
        expect.arrayContaining([
          { "android:name": "android.hardware.camera", "android:required": "false" },
          { "android:name": "android.hardware.camera.autofocus", "android:required": "false" },
        ]),
      );
    },
    30_000,
  );

  // Without it, a dark device paints AppCompat's #303030 between the splash and the first screen.
  it("paints the app window in the splash colour", async () => {
    const appTheme = await resolveAndroidAppThemeItems();
    expect(appTheme["android:windowBackground"]).toBe("@color/splashscreen_background");
  }, 30_000);

  it.each([
    ["Google Play", "0"],
    ["F-Droid", "1"],
  ])(
    "%s release enables code and resource shrinking through prebuild",
    async (_build, fdroidFlag) => {
      process.env.PASEO_FDROID_BUILD = fdroidFlag;
      const android = await resolveAndroidMods();

      expect(android.gradleProperties).toEqual(
        expect.arrayContaining([
          { type: "property", key: "android.enableMinifyInReleaseBuilds", value: "true" },
          { type: "property", key: "android.enableShrinkResourcesInReleaseBuilds", value: "true" },
        ]),
      );
    },
    30_000,
  );
});

it("follows system rotation on Android", async () => {
  const manifest = (await resolveAndroidMods()).manifest.manifest;
  const activity = manifest.application[0].activity.find(
    (entry: ManifestEntry) => entry.$["android:name"] === ".MainActivity",
  );
  expect(activity.$["android:screenOrientation"]).toBe("unspecified");
}, 30_000);

it("allows all orientations on iPhone and iPad", async () => {
  const { mkdtemp, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "paseo-ios-config-"));
  try {
    await symlink(join(__dirname, "assets"), join(root, "assets"), "dir");
    const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["ios"] });
    await compileModsAsync(exp, {
      projectRoot: root,
      introspect: true,
      platforms: ["ios"],
      assertMissingModProviders: false,
    });
    const plist = exp._internal.modResults.ios.infoPlist;
    const orientations = [
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ];
    expect(plist.UISupportedInterfaceOrientations).toEqual(orientations);
    expect(plist["UISupportedInterfaceOrientations~ipad"]).toEqual(orientations);
    expect(
      plist.UIApplicationSceneManifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication,
    ).toEqual([
      {
        UISceneConfigurationName: "Default Configuration",
        UISceneDelegateClassName: "PaseoSceneDelegate",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Scene startup is the integration boundary for the iOS keyboard window.
describe("hardware keyboard scene integration", () => {
  it("installs observation after Expo creates the scene window and is idempotent", () => {
    const {
      configureHardwareKeyboardAppDelegate,
    } = require("./modules/paseo-hardware-keyboard/app.plugin.js");
    const source =
      "import Expo\nclass Scene {\n  super.scene(scene, willConnectTo: session, options: connectionOptions)\n}\n";
    const configured = configureHardwareKeyboardAppDelegate(source);
    expect(configured).toContain("import PaseoHardwareKeyboard");
    expect(configured).toContain("PaseoHardwareKeyboardWindow.observing(window)");
    expect(configured.indexOf("super.scene")).toBeLessThan(
      configured.indexOf(".observing(window)"),
    );
    expect(configureHardwareKeyboardAppDelegate(configured)).toBe(configured);
  });
});

// Android Bold text bolds unstyled text at draw time after React Native measured it
// unbolded, which clips trailing words (#4057, #10152, #10850). The activity must opt out
// with a sparse Configuration() so other configuration fields still update live.
describe("Android Bold text opt-out", () => {
  const {
    configureIgnoreBoldTextMainActivity,
  } = require("./plugins/with-android-ignore-bold-text.js");
  const {
    configureDisplayMetricsActivity,
  } = require("./modules/paseo-display-metrics/app.plugin.js");
  const mainActivity = [
    "package sh.paseo",
    "import expo.modules.splashscreen.SplashScreenManager",
    "",
    "import android.os.Build",
    "import android.os.Bundle",
    "",
    "import com.facebook.react.ReactActivity",
    "",
    "class MainActivity : ReactActivity() {",
    "  override fun onCreate(savedInstanceState: Bundle?) {",
    "    super.onCreate(null)",
    "  }",
    "}",
    "",
  ].join("\n");

  it("zeroes fontWeightAdjustment on a sparse Configuration before attaching and is idempotent", () => {
    const configured = configureIgnoreBoldTextMainActivity(mainActivity);
    expect(configured).toMatch(/^import android\.content\.Context$/m);
    expect(configured).toMatch(/^import android\.content\.res\.Configuration$/m);
    expect(configured).toContain("override fun attachBaseContext(newBase: Context)");
    expect(configured).toContain("val override = Configuration()");
    expect(configured).not.toContain("Configuration(configuration)");
    expect(configured).toContain("override.fontWeightAdjustment = 0");
    expect(configured).toContain(
      "super.attachBaseContext(newBase.createConfigurationContext(override))",
    );
    expect(configured.indexOf("attachBaseContext")).toBeLessThan(configured.indexOf("onCreate"));
    expect(configureIgnoreBoldTextMainActivity(configured)).toBe(configured);
  });

  it("composes cleanly with withAndroidDisplayMetrics in both plugin orders", () => {
    const displayFirst = configureIgnoreBoldTextMainActivity(
      configureDisplayMetricsActivity(mainActivity),
    );
    const boldFirst = configureDisplayMetricsActivity(
      configureIgnoreBoldTextMainActivity(mainActivity),
    );

    for (const configured of [displayFirst, boldFirst]) {
      expect(configured).toContain("override fun attachBaseContext(newBase: Context)");
      expect(configured).toContain("val override = Configuration()");
      expect(configured).toContain("override.fontWeightAdjustment = 0");
      expect(configured).toContain("override fun onContentChanged()");
      expect(configured).toContain(
        "override fun onConfigurationChanged(newConfig: android.content.res.Configuration)",
      );
      expect(configured).toContain(
        "sh.paseo.displaymetrics.PaseoDisplayMetrics.syncWithWindow(this)",
      );
      expect(configureIgnoreBoldTextMainActivity(configured)).toBe(configured);
      expect(configureDisplayMetricsActivity(configured)).toBe(configured);
    }
  });

  it("fails the prebuild when the MainActivity template changes shape", () => {
    expect(() => configureIgnoreBoldTextMainActivity("package sh.paseo\n")).toThrow(
      /MainActivity class declaration/,
    );
  });

  it("fails the prebuild rather than duplicate an existing attachBaseContext override", () => {
    const withExistingOverride = mainActivity.replace(
      "override fun onCreate",
      "override fun attachBaseContext(newBase: Context) { super.attachBaseContext(newBase) }\n\n  override fun onCreate",
    );
    expect(() => configureIgnoreBoldTextMainActivity(withExistingOverride)).toThrow(
      /existing attachBaseContext override/,
    );
  });

  it("is registered in the app config", async () => {
    const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
    // Expo records function plugins by name.
    expect(exp.plugins).toContain("withAndroidIgnoreBoldText");
  }, 30_000);
});

describe("app icons", () => {
  it("copies the iOS Icon Composer bundle during prebuild", async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const prevCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "paseo-ios-icons-"));
    try {
      symlinkSync(resolve(__dirname, "assets"), join(root, "assets"));
      mkdirSync(join(root, "ios/Paseo.xcodeproj"), { recursive: true });
      mkdirSync(join(root, "ios/Paseo"), { recursive: true });
      writeFileSync(join(root, "ios/Paseo/AppDelegate.swift"), "import Expo\n");
      writeFileSync(join(root, "ios/Paseo/Paseo-Bridging-Header.h"), "");
      writeFileSync(join(root, "ios/Podfile"), "");
      writeFileSync(join(root, "ios/Podfile.properties.json"), "{}");

      const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["ios"] });
      expect(exp.ios?.icon).toBe("./assets/images/Paseo.icon");
      expect(exp.icon).toBe("./assets/images/icon.png");
      exp.mods = { ios: { dangerous: exp.mods.ios.dangerous } };
      process.chdir(root);
      await compileModsAsync(exp, {
        projectRoot: root,
        platforms: ["ios"],
        assertMissingModProviders: false,
      });

      const copiedBundle = join(root, "ios/Paseo/Paseo.icon");
      const iconJson = JSON.parse(readFileSync(join(copiedBundle, "icon.json"), "utf8"));
      const layer = iconJson.groups?.[0]?.layers?.[0]?.["image-name"];
      expect(layer).toBe("butterfly.svg");
      expect(existsSync(join(copiedBundle, "Assets", layer))).toBe(true);
      expect(existsSync(resolve(__dirname, exp.icon as string))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("generates Android adaptive foreground, monochrome, and background icon resources during prebuild", async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const prevCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "paseo-android-icons-"));
    try {
      symlinkSync(resolve(__dirname, "assets"), join(root, "assets"));
      mkdirSync(join(root, "android/app/src/main/res/values"), { recursive: true });
      mkdirSync(join(root, "android/app/src/main/java/sh/paseo"), { recursive: true });
      writeFileSync(
        join(root, "android/app/src/main/res/values/colors.xml"),
        "<resources></resources>\n",
      );
      writeFileSync(join(root, "android/app/proguard-rules.pro"), "");
      writeFileSync(
        join(root, "android/app/src/main/java/sh/paseo/MainApplication.kt"),
        "package sh.paseo\nclass MainApplication\n",
      );

      mkdirSync(join(root, "android/gradle/wrapper"), { recursive: true });
      writeFileSync(
        join(root, "android/gradle/wrapper/gradle-wrapper.properties"),
        "distributionUrl=fixture\n",
      );
      const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
      exp.mods = {
        android: {
          colors: exp.mods.android.colors,
          dangerous: exp.mods.android.dangerous,
        },
      };
      process.chdir(root);
      await compileModsAsync(exp, {
        projectRoot: root,
        platforms: ["android"],
        assertMissingModProviders: false,
      });

      const resDir = join(root, "android/app/src/main/res");
      const colorsXml = readFileSync(join(resDir, "values/colors.xml"), "utf8");
      expect(colorsXml).toContain('<color name="iconBackground">#000000</color>');

      for (const file of ["ic_launcher.xml", "ic_launcher_round.xml"]) {
        const xml = readFileSync(join(resDir, "mipmap-anydpi-v26", file), "utf8");
        expect(xml).toContain('<background android:drawable="@color/iconBackground"/>');
        expect(xml).toContain('<foreground android:drawable="@mipmap/ic_launcher_foreground"/>');
        expect(xml).toContain('<monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>');
      }

      expect(existsSync(join(resDir, "mipmap-xxxhdpi/ic_launcher_foreground.webp"))).toBe(true);
      expect(existsSync(join(resDir, "mipmap-xxxhdpi/ic_launcher_monochrome.webp"))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("declares separate any and maskable PWA icons that exist on disk", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const manifest = JSON.parse(readFileSync(resolve(__dirname, "public/manifest.json"), "utf8"));
    const purposes = manifest.icons.map((icon: { purpose: string }) => icon.purpose);
    expect(purposes).toContain("any");
    expect(purposes).toContain("maskable");
    expect(purposes).not.toContain("any maskable");
    for (const icon of manifest.icons) {
      expect(existsSync(resolve(__dirname, "public", icon.src.replace(/^\//, "")))).toBe(true);
    }
  });
});

const {
  configureGradleWrapper,
  configureAndroidBuildGradle,
  configureCompileSdk,
  configureAndroidAppBuildGradle,
  configureHermesCommand,
} = require("./plugins/with-android-gradle");

describe("withAndroidGradle", () => {
  it("generates the compatibility flags and retains release JVM test tasks", async () => {
    const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
    await compileModsAsync(exp, {
      projectRoot: __dirname,
      introspect: true,
      platforms: ["android"],
      assertMissingModProviders: false,
    });
    const properties = exp._internal.modResults.android.gradleProperties;
    for (const key of [
      "android.builtInKotlin",
      "android.newDsl",
      "android.onlyEnableUnitTestForTheTestedBuildType",
    ]) {
      expect(properties.find((property: { key: string }) => property.key === key)?.value).toBe(
        "false",
      );
    }
  }, 30_000);

  it("uses the default ProGuard file supported by AGP 9", () => {
    const configured = configureAndroidAppBuildGradle(
      "proguardFiles getDefaultProguardFile('proguard-android.txt'), 'proguard-rules.pro'",
    );
    expect(configured).toBe(
      "proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'",
    );
    expect(configureAndroidAppBuildGradle(configured)).toBe(configured);
    expect(() => configureAndroidAppBuildGradle("android {}\n")).toThrow("ProGuard");
  });
  it("lets the paseoHermesCommand property replace React Native's hermesc", () => {
    const template = [
      "react {",
      '    hermesCommand = new File("hermes-compiler").getAbsolutePath() + "/hermesc/%OS-BIN%/hermesc"',
      '    // hermesCommand = "$rootDir/my-custom-hermesc/bin/hermesc"',
      "}",
    ].join("\n");
    const configured = configureHermesCommand(template);
    expect(configured).toBe(
      template.replace(
        "hermesCommand = new File",
        "hermesCommand = findProperty('paseoHermesCommand') ?: new File",
      ),
    );
    expect(configureHermesCommand(configured)).toBe(configured);
    expect(() => configureHermesCommand("react {}\n")).toThrow("hermesCommand");
  });
  it("compiles against API 37.2 while preserving the target SDK setting", () => {
    const configured = configureCompileSdk(
      "android {\n    compileSdk rootProject.ext.compileSdkVersion\n    targetSdkVersion rootProject.ext.targetSdkVersion\n}\n",
    );
    expect(configured).toContain(
      "compileSdk { version = release(rootProject.ext.compileSdkVersion) { minorApiLevel = 2 } }",
    );
    expect(configured).toContain("targetSdkVersion rootProject.ext.targetSdkVersion");
    expect(configureCompileSdk(configured)).toBe(configured);
    expect(() => configureCompileSdk("android {}\n")).toThrow("compile SDK");
  });

  it("pins AGP 9 without changing other build dependencies", () => {
    const configured = configureAndroidBuildGradle(
      "classpath('com.android.tools.build:gradle')\nclasspath('com.facebook.react:react-native-gradle-plugin')\n",
    );
    expect(configured).toBe(
      "classpath('com.android.tools.build:gradle:9.5.3')\nclasspath('com.facebook.react:react-native-gradle-plugin')\n",
    );
    expect(configureAndroidBuildGradle(configured)).toBe(configured);
    expect(() => configureAndroidBuildGradle("dependencies {}\n")).toThrow("plugin dependency");
  });
  it("pins a Java 27 compatible distribution and its checksum, preserving wrapper settings", () => {
    const configured = configureGradleWrapper(
      "distributionBase=GRADLE_USER_HOME\ndistributionUrl=https\\://services.gradle.org/distributions/gradle-9.3.1-bin.zip\nnetworkTimeout=10000\ndistributionSha256Sum=old\n",
    );
    expect(configured).toContain(
      "distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.3-bin.zip\n",
    );
    expect(configured).toContain(
      "distributionSha256Sum=4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b\n",
    );
    expect(configured).toContain("distributionBase=GRADLE_USER_HOME\n");
    expect(configured).toContain("networkTimeout=10000\n");
    expect(configureGradleWrapper(configured)).toBe(configured);
  });

  it("adds the checksum when Expo's template has none", () => {
    const configured = configureGradleWrapper("distributionUrl=https\\://example.com/gradle.zip\n");
    expect(configured.match(/^distributionSha256Sum=/gm)).toHaveLength(1);
  });

  it("rejects a template without a distribution URL", () => {
    expect(() => configureGradleWrapper("networkTimeout=10000\n")).toThrow("distribution URL");
  });
});

const { getConfig } = requireFromExpoCli("@expo/config");
const { AndroidConfig } = requireFromExpo("expo/config-plugins");
const { withForkBuild } = require("./plugins/with-fork-build");

const forkFirebaseConfig = {
  project_info: { project_id: "fork-fixture" },
  client: [{ client_info: { android_client_info: { package_name: "sh.paseo.iexalt" } } }],
};

describe("fork build platform boundary", () => {
  beforeEach(() => {
    // Expo caches static app.config exports; re-evaluate for each environment fixture.
    delete require.cache[require.resolve("./app.config.js")];
    vi.stubEnv("APP_VARIANT", "fork");
    vi.stubEnv("EAS_BUILD_PLATFORM", undefined);
    vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", undefined);
    vi.stubEnv("FIREBASE_PROJECT_ID_FORK", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete require.cache[require.resolve("./app.config.js")];
  });

  it.each([undefined, "/missing/android-firebase.json"])(
    "rejects an EAS iOS fork build before reading Android credentials (%s)",
    (androidFile) => {
      vi.stubEnv("EAS_BUILD_PLATFORM", "ios");
      vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", androidFile);
      expect(() => getConfig(__dirname)).toThrow("Fork iOS builds are not supported");
    },
  );

  it.each([undefined, "/missing/android-firebase.json"])(
    "rejects local iOS mods without demanding Android credentials (%s)",
    async (androidFile) => {
      vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", androidFile);
      const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["ios"] });
      await expect(
        compileModsAsync(exp, {
          projectRoot: __dirname,
          introspect: true,
          platforms: ["ios"],
          assertMissingModProviders: false,
        }),
      ).rejects.toThrow("Fork iOS builds are not supported");
    },
    30_000,
  );

  it("rejects the maintained iOS release command before building dependencies or opening Expo", async () => {
    const { spawnSync } = await import("node:child_process");
    const npmCli = process.env.npm_execpath;
    if (!npmCli) {
      throw new Error("Run the config tests through npm or npx to provide npm_execpath.");
    }
    const result = spawnSync(process.execPath, [npmCli, "run", "ios:release", "--silent"], {
      cwd: __dirname,
      env: { ...process.env, APP_VARIANT: "fork" },
      encoding: "utf8",
      timeout: 25_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    const output = result.stdout + result.stderr;
    expect(output).toContain("Fork iOS builds are not supported");
    expect(output).not.toContain("build:client");
    expect(output).not.toContain("expo run:ios");
  }, 30_000);

  it("does not advertise an iOS identity or require credentials for generic fork config", () => {
    const { exp } = getConfig(__dirname);
    expect(exp.platforms).toEqual(["android"]);
    expect(exp.ios?.bundleIdentifier).toBeUndefined();
    expect(exp.android.package).toBe("sh.paseo.iexalt");
    expect(exp.extra.forkUpdatesEnabled).toBe(true);
  });

  it.each([
    ["production", "sh.paseo", "GOOGLE_SERVICE_INFO_PLIST_PROD"],
    ["development", "sh.paseo.debug", "GOOGLE_SERVICE_INFO_PLIST_DEBUG"],
  ])("preserves %s iOS identity and plist configuration", (variant, identifier, plistEnv) => {
    vi.stubEnv("APP_VARIANT", variant);
    vi.stubEnv("EAS_BUILD_PLATFORM", "ios");
    vi.stubEnv(plistEnv, "/fixture/GoogleService-Info.plist");
    const { exp } = getConfig(__dirname);
    expect(exp.ios.bundleIdentifier).toBe(identifier);
    expect(exp.ios.googleServicesFile).toBe("/fixture/GoogleService-Info.plist");
  });

  it.each([
    [undefined, undefined, undefined, "absolute decrypted JSON path"],
    ["relative.json", "fork-fixture", undefined, "absolute decrypted JSON path"],
    ["/missing/fork-firebase.json", "fork-fixture", undefined, "readable Firebase Android JSON"],
    ["fixture", undefined, "{}", "FIREBASE_PROJECT_ID_FORK"],
    ["fixture", "fork-fixture", "not-json", "readable Firebase Android JSON"],
    ["fixture", "wrong-project", JSON.stringify(forkFirebaseConfig), "expected project"],
    [
      "fixture",
      "fork-fixture",
      JSON.stringify({ ...forkFirebaseConfig, client: [] }),
      "sh.paseo.iexalt",
    ],
  ])(
    "rejects invalid fork Android credentials at Android generation (%s, %s)",
    async (androidFile, projectId, contents, message) => {
      const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const root = await mkdtemp(join(tmpdir(), "paseo-fork-config-"));
      try {
        const file = join(root, "google-services.json");
        if (contents !== undefined) await writeFile(file, contents);
        vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", androidFile === "fixture" ? file : androidFile);
        vi.stubEnv("FIREBASE_PROJECT_ID_FORK", projectId);
        await expect(resolveAndroidMods()).rejects.toThrow(message);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("validates the exact configured Android file that Expo copies during ordinary mods", async () => {
    const { mkdir, mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "paseo-fork-android-mods-"));
    try {
      const file = join(root, "fork-firebase.json");
      const manifestDir = join(root, "android/app/src/main");
      const manifestFile = join(manifestDir, "AndroidManifest.xml");
      await mkdir(manifestDir, { recursive: true });
      await writeFile(file, JSON.stringify(forkFirebaseConfig));
      await writeFile(
        manifestFile,
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="sh.paseo.iexalt"><application /></manifest>',
      );
      vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", file);
      vi.stubEnv("FIREBASE_PROJECT_ID_FORK", "fork-fixture");
      const { exp } = getConfig(__dirname, { skipPlugins: true });
      vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", "/missing/unused-environment-file.json");
      // Isolate the shipped fork guard and Expo's real file-copy mod from unrelated native plugins.
      const config = AndroidConfig.GoogleServices.withGoogleServicesFile(withForkBuild(exp));
      await compileModsAsync(config, {
        projectRoot: root,
        platforms: ["android"],
      });
      expect(
        JSON.parse(await readFile(join(root, "android/app/google-services.json"), "utf8")),
      ).toEqual(forkFirebaseConfig);
      expect(await readFile(manifestFile, "utf8")).toContain("sh.paseo.iexalt");

      const invalidFile = join(root, "invalid-firebase.json");
      await writeFile(invalidFile, JSON.stringify({ ...forkFirebaseConfig, client: [] }));
      vi.stubEnv("GOOGLE_SERVICES_FILE_FORK", file);
      const next = AndroidConfig.GoogleServices.withGoogleServicesFile(
        withForkBuild({
          ...exp,
          android: { ...exp.android, googleServicesFile: invalidFile },
          mods: {},
        }),
      );
      await expect(
        compileModsAsync(next, { projectRoot: root, platforms: ["android"] }),
      ).rejects.toThrow("sh.paseo.iexalt");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

it("registers the hardware keyboard plugin once", () => {
  const pluginPath = "./modules/paseo-hardware-keyboard/app.plugin";
  const { exp: config } = getConfig(__dirname);
  expect(config.plugins.filter((entry: unknown) => entry === pluginPath)).toHaveLength(1);
});
