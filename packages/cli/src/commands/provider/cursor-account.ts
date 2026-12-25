import { setTimeout as delay } from "node:timers/promises";
import { Command } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectToDaemon } from "../../utils/client.js";
import {
  withOutput,
  type CommandOptions,
  type OutputSchema,
  type SingleResult,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { requireFeature } from "../git/run.js";

const POLL_INTERVAL_MS = 1_000;

interface CursorAccount {
  status: string;
  expired?: true;
  attemptId?: string;
  url?: string | null;
}

const schema: OutputSchema<CursorAccount> = {
  idField: "status",
  columns: [],
  renderHuman: (result) => {
    const account = result.data as CursorAccount;
    const status = account.expired ? "expired" : account.status;
    return `Cursor SDK: ${status.replaceAll("_", " ")}${account.url ? `\n${account.url}` : ""}`;
  },
};

function failed(message: string) {
  return { code: "CURSOR_ACCOUNT_FAILED", message };
}

async function readAccount(client: DaemonClient, attemptId?: string): Promise<CursorAccount> {
  const { status, error, expired, attempt } = await client.getCursorSdkAuthStatus(attemptId);
  if (error) throw failed(error);
  return {
    status,
    ...(expired ? { expired } : {}),
    ...(attempt ? { attemptId: attempt.id, url: attempt.url } : {}),
  };
}

async function signIn(
  client: DaemonClient,
  options: CommandOptions & { wait?: boolean },
): Promise<CursorAccount> {
  const started = await client.startCursorSdkSignIn();
  if (started.error || !started.attemptId || !started.url)
    throw failed(started.error ?? "The host did not return a Cursor sign-in link.");
  if (options.wait === false)
    return { status: "pending", attemptId: started.attemptId, url: started.url };
  process.stderr.write(`Open this link to sign in to Cursor:\n${started.url}\n`);
  // The host ends an attempt nobody finishes, so this always settles.
  for (;;) {
    const account = await readAccount(client, started.attemptId);
    if (account.status !== "pending") return account;
    await delay(POLL_INTERVAL_MS);
  }
}

async function cancel(client: DaemonClient): Promise<CursorAccount> {
  const { attemptId } = await readAccount(client);
  if (!attemptId) throw failed("No Cursor sign-in is waiting on this host.");
  const { error } = await client.cancelCursorSdkSignIn(attemptId);
  if (error) throw failed(error);
  return readAccount(client);
}

async function signOut(client: DaemonClient): Promise<CursorAccount> {
  const { error } = await client.signOutCursorSdk();
  if (error) throw failed(error);
  return readAccount(client);
}

export async function runCursorAccount(
  options: CommandOptions,
  run: (client: DaemonClient) => Promise<CursorAccount>,
): Promise<SingleResult<CursorAccount>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    requireFeature(client, "cursorSdkAuthRecovery");
    return { type: "single", data: await run(client), schema };
  } finally {
    await client.close();
  }
}

export function createCursorAccountCommand(): Command {
  const account = new Command("cursor-account").description("Manage the host's Cursor SDK account");
  const add = (command: Command, run: typeof signIn) =>
    addJsonAndDaemonHostOptions(command).action(
      withOutput((options: CommandOptions, _command: Command) =>
        runCursorAccount(options, (client) => run(client, options)),
      ),
    );
  add(account.command("status").description("Show the sign-in state"), (client) =>
    readAccount(client),
  );
  add(
    account
      .command("sign-in")
      .description("Print a sign-in link and wait until it is used")
      .option("--no-wait", "Return the link immediately; check progress with status"),
    signIn,
  );
  add(account.command("cancel").description("Cancel the waiting sign-in"), cancel);
  add(account.command("sign-out").description("Sign the host out of Cursor SDK"), signOut);
  return account;
}
