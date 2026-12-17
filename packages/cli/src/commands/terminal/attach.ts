import { StringDecoder } from "node:string_decoder";
import type { Command } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { AttachOutput } from "./attach-output.js";
import { createStopWatcher } from "../../utils/wait-for-stop.js";
import {
  connectTerminalClient,
  toTerminalCommandError,
  type TerminalCommandOptions,
} from "./shared.js";

const DETACH_KEY = 0x1d; // Ctrl+]
const MAX_PENDING_OUTPUT_BYTES = 4 * 1024 * 1024;
// Reset replayed keyboard, paste, mouse, cursor and screen modes without clearing scrollback.
const RESTORE_TERMINAL_MODES =
  "\x1b[0m\x1b[?1;6;9;47;1000;1002;1003;1004;1005;1006;1015;1016;1047;1049;2004;2026l" +
  "\x1b>\x1b(B\x1b)B\x1b[r\x1b[?7;25h\x1b[0 q";

export async function runAttachCommand(
  terminalId: string,
  options: TerminalCommandOptions,
  _command: Command,
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw { code: "TTY_REQUIRED", message: "Terminal attach requires a TTY on stdin and stdout." };
  }

  const { daemonClient, close } = await connectTerminalClient(options.daemonTarget);
  try {
    const features = daemonClient.getLastServerInfoMessage()?.features;
    if (
      !features?.["terminal-restore-modes"] ||
      !features.terminalInputAck ||
      !features.terminalResizeAck
    ) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to attach to a terminal from the CLI.",
      };
    }
    await attachTerminal(daemonClient, terminalId);
  } catch (error) {
    throw toTerminalCommandError("TERMINAL_ATTACH_FAILED", "attach to terminal", error);
  } finally {
    await close().catch(() => {});
  }
}

async function attachTerminal(client: DaemonClient, terminalId: string): Promise<void> {
  const { stdin, stdout } = process;
  const wasRaw = stdin.isRaw;
  const decoder = new StringDecoder("utf8");
  const terminalOutput = new AttachOutput();
  const abort = new AbortController();
  const watcher = createStopWatcher({ client, signal: abort.signal });
  let rejectFailure: (error: unknown) => void = () => {};
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject;
  });
  const fail = (error: unknown) => {
    rejectFailure(error);
    abort.abort();
  };
  const stopped = Promise.race([watcher.stopped, failure]);
  let finishReplay: () => void = () => {};
  const replayed = new Promise<void>((resolve) => {
    finishReplay = resolve;
  });
  let subscription: ReturnType<DaemonClient["observeTerminal"]> | undefined;
  let unsubscribe: (() => void) | undefined;
  let raw = false;
  let receivedOutput = false;
  let resizing = false;
  let lastSize = { rows: stdout.rows || 24, cols: stdout.columns || 80 };

  async function resize() {
    if (resizing || watcher.isSettled()) return;
    resizing = true;
    try {
      const rows = stdout.rows;
      const cols = stdout.columns;
      if (!rows || !cols || (lastSize.rows === rows && lastSize.cols === cols)) return;
      const result = await client.resizeTerminal({
        terminalId,
        rows,
        cols,
        intent: "update",
      });
      if (result.error) throw new Error(result.error);
      lastSize = { rows, cols };
    } finally {
      resizing = false;
    }
    // A resize event can arrive while the request is in flight.
    if (lastSize.rows !== stdout.rows || lastSize.cols !== stdout.columns) {
      await resize();
    }
  }

  const onResize = () => void resize().catch(fail);
  const stop = () => abort.abort();
  const onInput = (chunk: Buffer) => {
    stdin.pause();
    const detach = chunk.indexOf(DETACH_KEY);
    let data = decoder.write(detach < 0 ? chunk : chunk.subarray(0, detach));
    if (detach >= 0) data += decoder.end();
    void (async () => {
      if (data) await client.sendTerminalInputAndWait(terminalId, data);
      if (detach >= 0) stop();
      else if (!watcher.isSettled()) stdin.resume();
    })().catch(fail);
  };

  try {
    const claimed = await Promise.race([
      client.resizeTerminal({ terminalId, ...lastSize, intent: "claim" }),
      stopped,
    ]);
    if (!claimed || watcher.isSettled()) return;
    if (claimed.error || !claimed.applied) {
      throw new Error(claimed.error ?? "Unable to claim terminal size");
    }
    stdin.on("error", fail);
    stdout.on("error", fail);
    stdin.once("end", stop);
    process.once("SIGHUP", stop);
    stdin.setRawMode(true);
    raw = true;
    subscription = client.observeTerminal(terminalId, (event) => {
      if (watcher.isSettled()) return;
      let output: string;
      if (event.type === "output") {
        output = terminalOutput.write(event.data);
      } else if (event.replay.type === "data") {
        output = terminalOutput.write(event.replay.data);
      } else {
        terminalOutput.reset();
        if (event.replay.type === "end") finishReplay();
        return;
      }
      if (output) {
        receivedOutput = true;
        stdout.write(output);
        if (stdout.writableLength > MAX_PENDING_OUTPUT_BYTES) {
          fail(new Error("Terminal output could not keep up"));
        }
      }
    });
    unsubscribe = subscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "terminal_stream_exit") return;
        if (message.payload.error) fail(new Error(message.payload.error));
        else stop();
      },
    });

    const ready = subscription.ready;
    const interact = async () => {
      const payload = await ready;
      if (payload.error) throw new Error(payload.error);
      await replayed;
      if (watcher.isSettled()) return;
      stdout.on("resize", onResize);
      await resize();
      if (watcher.isSettled()) return;
      stdin.on("data", onInput);
      stdin.resume();
      await stopped;
    };
    await Promise.race([interact(), stopped]);
  } finally {
    watcher.dispose();
    finishReplay();
    process.off("SIGHUP", stop);
    stdin.off("end", stop);
    stdin.off("data", onInput);
    stdin.off("error", fail);
    stdin.pause();
    stdout.off("resize", onResize);
    if (raw && !stdin.destroyed) stdin.setRawMode(wasRaw);
    if (receivedOutput && !stdout.destroyed) stdout.write(RESTORE_TERMINAL_MODES);
    unsubscribe?.();
    await subscription?.release().catch(() => {});
    stdout.off("error", fail);
  }
}
