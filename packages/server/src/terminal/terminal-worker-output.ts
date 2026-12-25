import { TerminalOutputCoalescer } from "./terminal-output-coalescer.js";
import type { TerminalWorkerToParentMessage } from "./terminal-worker-protocol.js";
import type { LocalTerminalSession } from "./terminal.js";

export function forwardTerminalOutput(
  session: LocalTerminalSession,
  sendToController: (message: TerminalWorkerToParentMessage) => void,
) {
  // Coalesce pty output chunks into a single frame per ~5ms window so a burst of small
  // chunks no longer costs one socket write each. The batch carries the LAST chunk's
  // revision (the highest) so downstream snapshot replay dedup stays correct.
  let pendingOutputRevision: number | undefined;
  const outputCoalescer = new TerminalOutputCoalescer({
    timers: { setTimeout, clearTimeout },
    onFlush: ({ payload }) => {
      const revision = pendingOutputRevision;
      pendingOutputRevision = undefined;
      sendToController({
        type: "terminalMessage",
        terminalId: session.id,
        message: { type: "output", data: payload.toString("utf8"), revision },
        replayPreamble: session.getReplayPreamble(),
      });
    },
  });

  const unsubscribeMessage = session.subscribe((message) => {
    if (message.type === "output") {
      pendingOutputRevision = message.revision;
      outputCoalescer.handle(message.data);
      return;
    }
    // Non-output messages (snapshotReady/titleChange) must not jump
    // ahead of buffered output: flush the coalescer first, then forward.
    outputCoalescer.flush();
    sendToController({
      type: "terminalMessage",
      terminalId: session.id,
      message,
      replayPreamble: session.getReplayPreamble(),
    });
  });
  return { outputCoalescer, unsubscribeMessage };
}
