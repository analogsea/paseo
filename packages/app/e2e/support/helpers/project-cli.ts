import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { getE2EDaemonPort } from "./daemon-port";

export async function runProjectCli(
  args: string[],
  options: { cwd: string; port?: number; home?: string },
) {
  const home = options.home ?? process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("Missing isolated daemon home");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      path.resolve(__dirname, "../../../../cli/dist/index.js"),
      "--host",
      `127.0.0.1:${options.port ?? getE2EDaemonPort()}`,
      ...args,
      "--json",
    ],
    {
      cwd: options.cwd,
      env: {
        NODE_ENV: "test",
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL,
        GIT_TERMINAL_PROMPT: "0",
        SystemRoot: process.env.SystemRoot,
        PASEO_HOME: home,
      },
      timeout: 125_000,
    },
  );
  return JSON.parse(stdout) as unknown;
}
