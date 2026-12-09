import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

export function findTestBash(): string | undefined {
  for (const command of ["/bin/bash", "bash"]) {
    const result = spawnSync(command, ["-c", 'printf "%s" "$BASH"'], {
      encoding: "utf8",
      env: { ...process.env, BASH_ENV: undefined },
    });
    if (result.status === 0 && isAbsolute(result.stdout)) return result.stdout;
  }
  return undefined;
}
