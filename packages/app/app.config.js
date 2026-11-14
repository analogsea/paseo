const fs = require("node:fs");
const path = require("node:path");
const pkg = require("./package.json");
const withAndroidAsyncStorageSize = require("./plugins/with-android-async-storage-size");
const withAndroidDisableViewPreallocation = require("./plugins/with-android-disable-view-preallocation");
const withAndroidIgnoreBoldText = require("./plugins/with-android-ignore-bold-text");
const withAndroidOptionalCamera = require("./plugins/with-android-optional-camera");
const withAndroidProfileable = require("./plugins/with-android-profileable");
const withAndroidSplashWindowBackground = require("./plugins/with-android-splash-window-background");
const withAndroidTransparentNavigationBar = require("./plugins/with-android-transparent-navigation-bar");
const withAndroidGradle = require("./plugins/with-android-gradle");
const withFdroidAutolinking = require("./plugins/with-fdroid-autolinking");
const withPasteInput = require("./plugins/with-paste-input");
const withAndroidScroll = require("./modules/paseo-scroll/app.plugin");
const withAndroidDisplayMetrics = require("./modules/paseo-display-metrics/app.plugin");
const withAndroidSavedState = require("./modules/paseo-saved-state/app.plugin");
const withAndroidHardwareKeyboard = require("./modules/paseo-hardware-keyboard/app.plugin");
const { getNativeReleaseVersion } = require("./native-release-version");
const { resolveAppVariant, resolvePreferencesMigrationBridge } = require("./app-variant");
const { withForkBuild, assertForkBuildPlatform } = require("./plugins/with-fork-build");
const appVariant = process.env.APP_VARIANT ?? "production";
assertForkBuildPlatform(appVariant, process.env.EAS_BUILD_PLATFORM);
const isFdroidBuild = process.env.PASEO_FDROID_BUILD === "1";
const isWatchdogBuild = process.env.PASEO_WATCHDOG_BUILD === "1";
const isProfileBuild = process.env.PASEO_PROFILE_BUILD === "1";
const isPreferencesMigrationBridge = resolvePreferencesMigrationBridge(
  appVariant,
  process.env.PASEO_PREFS_MIGRATION_BRIDGE === "1",
);

const buildProfile = isFdroidBuild
  ? {
      androidPermissions: [
        "RECORD_AUDIO",
        "android.permission.RECORD_AUDIO",
        "android.permission.MODIFY_AUDIO_SETTINGS",
      ],
      cameraPlugins: [],
      fdroidPlugins: [withFdroidAutolinking],
      notificationPlugins: [],
    }
  : {
      androidPermissions: [
        "RECORD_AUDIO",
        "android.permission.RECORD_AUDIO",
        "android.permission.MODIFY_AUDIO_SETTINGS",
        "CAMERA",
        "android.permission.CAMERA",
      ],
      cameraPlugins: [
        [
          "expo-camera",
          {
            cameraPermission:
              "Allow $(PRODUCT_NAME) to access your camera to scan pairing QR codes.",
          },
        ],
      ],
      fdroidPlugins: [],
      notificationPlugins: [
        [
          "expo-notifications",
          {
            icon: "./assets/images/notification-icon.png",
            color: "#20744A",
          },
        ],
      ],
    };

function resolveSecretFile(params) {
  const fromEnv = process.env[params.envKey];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }

  const fallbackAbsolutePath = path.resolve(__dirname, params.fallbackRelativePath);
  if (fs.existsSync(fallbackAbsolutePath)) {
    return params.fallbackRelativePath;
  }

  return undefined;
}

const firebaseVariants = {
  production: {
    googleServicesFile: resolveSecretFile({
      envKey: "GOOGLE_SERVICES_FILE_PROD",
      fallbackRelativePath: "./.secrets/google-services.prod.json",
    }),
    googleServiceInfoPlist: resolveSecretFile({
      envKey: "GOOGLE_SERVICE_INFO_PLIST_PROD",
      fallbackRelativePath: "./.secrets/GoogleService-Info.prod.plist",
    }),
  },
  development: {
    googleServicesFile: resolveSecretFile({
      envKey: "GOOGLE_SERVICES_FILE_DEBUG",
      fallbackRelativePath: "./.secrets/google-services.debug.json",
    }),
    googleServiceInfoPlist: resolveSecretFile({
      envKey: "GOOGLE_SERVICE_INFO_PLIST_DEBUG",
      fallbackRelativePath: "./.secrets/GoogleService-Info.debug.plist",
    }),
  },
};

const nativeReleaseVersion = getNativeReleaseVersion(pkg.version);
const variantIdentity = resolveAppVariant(
  appVariant,
  nativeReleaseVersion.androidVersionCode,
  pkg.version,
  process.env.PASEO_ANDROID_VERSION_CODE,
);
const variant =
  appVariant === "fork"
    ? { googleServicesFile: process.env.GOOGLE_SERVICES_FILE_FORK?.trim() }
    : (firebaseVariants[appVariant] ?? firebaseVariants.production);

export default {
  expo: {
    name: variantIdentity.name,
    slug: "paseo",
    version: nativeReleaseVersion.appVersion,
    orientation: "default",
    icon: "./assets/images/icon.png",
    scheme: "paseo",
    userInterfaceStyle: "automatic",
    newArchEnabled: true,
    ...(appVariant === "fork" ? { platforms: ["android"] } : {}),
    ios: {
      icon: "./assets/images/Paseo.icon",
      supportsTablet: true,
      infoPlist: {
        NSMicrophoneUsageDescription: "This app needs access to the microphone for voice commands.",
        ITSAppUsesNonExemptEncryption: false,
      },
      bundleIdentifier: variantIdentity.iosBundleIdentifier,
      ...(variant.googleServiceInfoPlist
        ? { googleServicesFile: variant.googleServiceInfoPlist }
        : {}),
      buildNumber: nativeReleaseVersion.iosBuildNumber,
    },
    android: {
      adaptiveIcon: {
        backgroundColor: "#000000",
        foregroundImage: "./assets/images/android-icon-foreground.png",
        monochromeImage: "./assets/images/android-icon-monochrome.png",
      },
      edgeToEdgeEnabled: true,
      predictiveBackGestureEnabled: false,
      softwareKeyboardLayoutMode: "resize",
      // Allow HTTP connections for local network hosts (required for release builds)
      usesCleartextTraffic: true,
      permissions: [
        ...buildProfile.androidPermissions,
        // The second lets the fork updater replace itself without Android's confirmation.
        ...(appVariant === "fork"
          ? ["REQUEST_INSTALL_PACKAGES", "UPDATE_PACKAGES_WITHOUT_USER_ACTION"]
          : []),
      ],
      package: variantIdentity.androidPackage,
      versionCode: isPreferencesMigrationBridge ? 11001 : variantIdentity.androidVersionCode,
      ...(variant.googleServicesFile ? { googleServicesFile: variant.googleServicesFile } : {}),
    },
    web: {
      output: "single",
      favicon: "./assets/images/favicon.png",
    },
    autolinking: {
      searchPaths: ["../../node_modules", "./node_modules"],
    },
    plugins: [
      "./modules/paseo-hardware-keyboard/app.plugin",
      ...(appVariant === "fork" ? [withForkBuild] : []),
      withAndroidGradle,
      "expo-router",
      withPasteInput,
      withAndroidScroll,
      withAndroidDisplayMetrics,
      withAndroidSavedState,
      withAndroidDisableViewPreallocation,
      withAndroidIgnoreBoldText,
      withAndroidHardwareKeyboard,
      [withAndroidAsyncStorageSize, 64],
      ...buildProfile.cameraPlugins,
      withAndroidOptionalCamera,
      [
        "expo-splash-screen",
        {
          image: "./assets/images/splash-icon.png",
          imageWidth: 200,
          resizeMode: "contain",
          backgroundColor: "#ffffff",
          dark: {
            backgroundColor: "#000000",
          },
        },
      ],
      withAndroidSplashWindowBackground,
      withAndroidTransparentNavigationBar,
      ...buildProfile.notificationPlugins,
      "expo-audio",
      // The terminal's bundled Nerd Font; see assets/fonts/meslolgs-nf/README.md.
      // Android groups both weights under one family so fontWeight picks Bold.
      [
        "expo-font",
        {
          android: {
            fonts: [
              {
                fontFamily: "MesloLGS Nerd Font",
                fontDefinitions: [
                  { path: "./assets/fonts/meslolgs-nf/meslolgs_nf_regular.ttf", weight: 400 },
                  { path: "./assets/fonts/meslolgs-nf/meslolgs_nf_bold.ttf", weight: 700 },
                ],
              },
            ],
          },
          ios: {
            fonts: [
              "./assets/fonts/meslolgs-nf/meslolgs_nf_regular.ttf",
              "./assets/fonts/meslolgs-nf/meslolgs_nf_bold.ttf",
            ],
          },
        },
      ],
      [
        "expo-gradle-jvmargs",
        {
          xmx: "4096m",
          maxMetaspace: "1024m",
        },
      ],
      [
        "expo-build-properties",
        {
          ios: {
            enableSceneSupport: true,
            deploymentTarget: "16.4",
          },
          android: {
            minSdkVersion: 29,
            kotlinVersion: "2.3.20",
            enableMinifyInReleaseBuilds: true,
            enableShrinkResourcesInReleaseBuilds: true,
            // Allow HTTP connections for local network hosts in release builds
            usesCleartextTraffic: true,
            enableMinifyInReleaseBuilds: true,
            enableShrinkResourcesInReleaseBuilds: true,
            // R8 keeps names so each release changes few dex bytes and APK deltas stay
            // small. zstd-jni ships no consumer rules and its JNI reads Java fields.
            extraProguardRules: [
              "-dontobfuscate",
              // Preserve the old default file's optimization policy under AGP 9.
              "-dontoptimize",
              "-keep class com.github.luben.zstd.** { *; }",
            ].join("\n"),
          },
        },
      ],
      ...buildProfile.fdroidPlugins,
      ...(isProfileBuild || isWatchdogBuild ? [withAndroidProfileable] : []),
    ],
    experiments: {
      typedRoutes: true,
      reactCompiler: true,
      autolinkingModuleResolution: true,
    },
    extra: {
      fdroidBuild: isFdroidBuild,
      profileBuild: isProfileBuild,
      watchdogBuild: isWatchdogBuild,
      diagnosticRevision: process.env.PASEO_DIAGNOSTIC_REVISION,
      diagnosticBuildTime: process.env.PASEO_DIAGNOSTIC_BUILD_TIME,
      forkUpdatesEnabled: appVariant === "fork",
      preferencesMigrationBridge: isPreferencesMigrationBridge,
      preferencesMigrationReceiver: appVariant === "fork",
      router: {},
      eas: {
        projectId: "3a777534-569c-47e5-81ad-1a4e47d5127c",
      },
    },
    owner: "iexalt",
  },
};
