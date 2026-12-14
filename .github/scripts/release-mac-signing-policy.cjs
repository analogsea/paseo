const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { X509Certificate } = require("node:crypto");
const { copyFileSync, readFileSync, realpathSync } = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");
const entitlementsDir = path.join(root, "packages/desktop/build");
const codesign = "/usr/bin/codesign";
const disableLibraryValidation = "com.apple.security.cs.disable-library-validation";

function personalCertificateSha1() {
  const pem = readFileSync(path.join(root, "nix/paseo-macos-codesign.pem"));
  return new X509Certificate(pem).fingerprint.replaceAll(":", "").toLowerCase();
}

function assertPersonalCertificateSha1(pin) {
  assert.equal(
    pin,
    personalCertificateSha1(),
    "Expected the pinned personal macOS release certificate",
  );
}

function runtimeBundles(appPath) {
  const frameworks = path.join(appPath, "Contents", "Frameworks");
  return [
    { bundle: path.join(frameworks, "Paseo Helper.app"), role: "inherit" },
    { bundle: path.join(frameworks, "Paseo Helper (GPU).app"), role: "inherit" },
    { bundle: path.join(frameworks, "Paseo Helper (Renderer).app"), role: "inherit" },
    { bundle: path.join(frameworks, "Paseo Helper (Plugin).app"), role: "plugin" },
    { bundle: appPath, role: "main" },
  ];
}

const run = (file, args) => execFileSync(file, args, { stdio: "pipe", timeout: 120_000 });

function personalCertificateRequirement(pin) {
  assertPersonalCertificateSha1(pin);
  return `certificate leaf = H"${pin}"`;
}

function verifyPersonalRuntimeBundles(appPath, pin, invoke = run) {
  const requirement = personalCertificateRequirement(pin);
  for (const { bundle } of runtimeBundles(appPath)) {
    invoke(codesign, ["--verify", "--strict", `-R=${requirement}`, bundle]);
  }
}

function signPersonalRuntimeBundles({ appPath, pin, keychain, work, invoke = run }) {
  assertPersonalCertificateSha1(pin);
  const bundles = runtimeBundles(realpathSync(appPath));
  for (const { bundle } of bundles) {
    assert.equal(realpathSync(bundle), bundle, "Unexpected symlink in an Electron runtime bundle");
  }
  const plists = {
    main: path.join(work, "personal-main.plist"),
    inherit: path.join(work, "personal-inherit.plist"),
    plugin: path.join(entitlementsDir, "entitlements.mac.plugin.plist"),
  };
  copyFileSync(path.join(entitlementsDir, "entitlements.mac.plist"), plists.main);
  copyFileSync(path.join(entitlementsDir, "entitlements.mac.inherit.plist"), plists.inherit);
  for (const plist of [plists.main, plists.inherit]) {
    invoke("/usr/libexec/PlistBuddy", ["-c", `Add :${disableLibraryValidation} bool true`, plist]);
  }
  for (const { bundle, role } of bundles) {
    // Seal the outer app last. Other nested code keeps the normal release signature.
    invoke(codesign, [
      "--force",
      "--keychain",
      keychain,
      "--sign",
      pin,
      "--timestamp=none",
      "--options",
      "runtime",
      "--entitlements",
      plists[role],
      bundle,
    ]);
  }
}

module.exports = {
  assertPersonalCertificateSha1,
  personalCertificateSha1,
  personalCertificateRequirement,
  signPersonalRuntimeBundles,
  verifyPersonalRuntimeBundles,
};

if (require.main === module) {
  const [action, pin, appPath, keychain, work] = process.argv.slice(2);
  if (action === "check-pin") assertPersonalCertificateSha1(pin);
  else if (action === "sign") signPersonalRuntimeBundles({ appPath, pin, keychain, work });
  else if (action === "verify") verifyPersonalRuntimeBundles(appPath, pin);
  else throw new Error("Expected check-pin, sign or verify");
}
