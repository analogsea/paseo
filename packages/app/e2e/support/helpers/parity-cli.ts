import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { expect } from "@playwright/test";
import { z } from "zod";
import { getE2EDaemonPort } from "./daemon-port";
import { killProcessTree } from "./spawn-node";

const cliEntry = path.resolve(__dirname, "../../../../cli/dist/index.js");

interface CliOptions {
  port?: number;
  localHome?: boolean;
  callerAgentId?: string;
  input?: string;
  exitCode?: 1;
}

export function startCli(session: { cwd: string }, args: string[], options: CliOptions = {}) {
  const home = process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("Missing isolated daemon home");
  const workerPort = getE2EDaemonPort();
  const port = options.port ?? Number(workerPort);
  if (port === 6767) throw new Error("Cannot use the production daemon for parity tests");
  const target = options.localHome ? ["--home", home] : ["--host", `127.0.0.1:${port}`];
  const child = spawn(process.execPath, [cliEntry, ...target, ...args], {
    cwd: session.cwd,
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      SystemRoot: process.env.SystemRoot,
      PASEO_HOME: home,
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      ...(options.callerAgentId ? { PASEO_AGENT_ID: options.callerAgentId } : {}),
      CI_DEEP_OWNER: process.env.CI_DEEP_OWNER,
    },
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (child.stdin) {
    // A command may reject before consuming stdin. Use its exit and stderr for that failure.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  }
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  // An executable launch error belongs to the bounded wait or the follow assertion.
  void closed.catch(() => {});
  return { child, closed, stdout: () => stdout, stderr: () => stderr };
}

export async function cliJson(
  session: { cwd: string },
  args: string[],
  options: CliOptions = {},
): Promise<unknown> {
  const run = startCli(session, [...args, "--json"], options);
  const deadline = setTimeout(() => {
    run.child.kill("SIGKILL");
  }, 20_000);
  try {
    const result = await run.closed;
    expect(result, `paseo ${args.join(" ")}\n${run.stderr()}\n${run.stdout()}`).toEqual([
      options.exitCode ?? 0,
      null,
    ]);
    if (options.exitCode) {
      expect(run.stdout().trim()).toBe("");
      return z.object({ error: z.unknown() }).parse(JSON.parse(run.stderr())).error;
    }
    return JSON.parse(run.stdout());
  } finally {
    clearTimeout(deadline);
    await killProcessTree(run.child);
  }
}

export function cli(session: { cwd: string }, ...args: string[]): Promise<unknown> {
  return cliJson(session, args);
}
