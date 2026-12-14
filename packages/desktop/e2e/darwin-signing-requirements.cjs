const path = require("node:path");
const EXECUTABLE_NAME = "Paseo";
const DARWIN_DISABLE_LIBRARY_VALIDATION = "com.apple.security.cs.disable-library-validation";
function getMacHelperBundlePath(appPath, suffix = "") {
  return path.join(appPath, "Contents", "Frameworks", `${EXECUTABLE_NAME} Helper${suffix}.app`);
}

module.exports = function signingRequirements(appPath, personalRelease) {
  const expectedBundles = [
    {
      label: `${EXECUTABLE_NAME}.app`,
      bundlePath: appPath,
      expectedKeys: ["com.apple.security.cs.allow-jit", "com.apple.security.device.audio-input"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper.app`,
      bundlePath: getMacHelperBundlePath(appPath, ""),
      expectedKeys: ["com.apple.security.cs.allow-jit"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper (GPU).app`,
      bundlePath: getMacHelperBundlePath(appPath, " (GPU)"),
      expectedKeys: ["com.apple.security.cs.allow-jit"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper (Renderer).app`,
      bundlePath: getMacHelperBundlePath(appPath, " (Renderer)"),
      expectedKeys: ["com.apple.security.cs.allow-jit"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper (Plugin).app`,
      bundlePath: getMacHelperBundlePath(appPath, " (Plugin)"),
      expectedKeys: [
        "com.apple.security.cs.allow-jit",
        "com.apple.security.cs.allow-unsigned-executable-memory",
        DARWIN_DISABLE_LIBRARY_VALIDATION,
      ],
    },
  ];

  return expectedBundles.map(({ label, bundlePath, expectedKeys }) => {
    const requiredKeys =
      personalRelease && !expectedKeys.includes(DARWIN_DISABLE_LIBRARY_VALIDATION)
        ? [...expectedKeys, DARWIN_DISABLE_LIBRARY_VALIDATION].sort()
        : expectedKeys;
    return { label, bundlePath, expectedKeys: requiredKeys };
  });
};
