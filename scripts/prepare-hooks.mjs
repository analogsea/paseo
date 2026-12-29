import { execFileSync, execSync } from "node:child_process";

if (process.env.LEFTHOOK !== "0") {
  const [gitDir, commonDir] = execFileSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
    { encoding: "utf8" },
  )
    .trimEnd()
    .split(/\r?\n/);
  if (gitDir === commonDir) {
    execSync("npm run hooks:install", { stdio: "inherit" });
  }
}
