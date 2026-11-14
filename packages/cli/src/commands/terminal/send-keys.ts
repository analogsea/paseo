import type { Command } from "commander";
import { renderErrorAsync, toCommandError } from "../../output/render-async.js";
import { extractOutputOptions } from "../../output/with-output.js";
import {
  connectTerminalClient,
  resolveTerminalId,
  toTerminalCommandError,
  writeStructuredTerminalOutput,
  type TerminalCommandOptions,
} from "./shared.js";

export interface TerminalSendKeysOptions extends TerminalCommandOptions {
  literal?: boolean;
}

export async function runSendKeysCommand(
  terminalId: string,
  keys: string[],
  options: TerminalSendKeysOptions,
  _command: Command,
): Promise<void> {
  const outputOptions = extractOutputOptions(options);
  try {
    const payload = await executeSendKeysCommand(terminalId, keys, options);
    if (outputOptions.format !== "table") {
      await writeStructuredTerminalOutput(outputOptions.format, payload);
    }
  } catch (err) {
    const output = await renderErrorAsync(toCommandError(err), outputOptions);
    process.stderr.write(output + "\n");
    process.exit(1);
  }
}

async function executeSendKeysCommand(
  terminalId: string,
  keys: string[],
  options: TerminalSendKeysOptions,
): Promise<{ terminalId: string; keysSent: number }> {
  const { client, daemonClient, close } = await connectTerminalClient(options.daemonTarget);

  try {
    const resolvedId = await resolveTerminalId(client, terminalId);
    if (!resolvedId) {
      throw {
        code: "TERMINAL_NOT_FOUND",
        message: `No terminal found matching: ${terminalId}`,
        details: "Use `paseo terminal ls --all` to list available terminals.",
      };
    }

    const { written } = await daemonClient.sendTerminalKeysAndWait(resolvedId, keys, {
      literal: options.literal,
    });

    return {
      terminalId: resolvedId,
      keysSent: written,
    };
  } catch (err) {
    throw toTerminalCommandError("TERMINAL_SEND_KEYS_FAILED", "send terminal keys", err);
  } finally {
    await close().catch(() => {});
  }
}
