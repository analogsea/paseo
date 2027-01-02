import {
  parseServerInfoStatusPayload,
  WriteAuthorityTakeoverResponseSchema,
  type ServerInfoStatusPayload,
  type WSHelloMessage,
} from "@getpaseo/protocol/messages";
import {
  FrameTransport,
  FrameTransportProtocolError,
  selectFrameCodec,
  type FrameCodec,
} from "@getpaseo/protocol/frame-transport";
import { asUint8Array } from "@getpaseo/protocol/terminal-stream-protocol";
import type { DaemonTransport } from "./daemon-client-transport-types.js";

type Receipt = Extract<
  import("@getpaseo/protocol/messages").SessionOutboundMessage,
  { type: "session.write_authority.takeover.response" }
>["payload"]["result"];

export interface ProtectedReplacementOptions {
  /** Cancel staging. Once commit is sent, the SDK still resolves its ownership. */
  signal?: AbortSignal;
  /** Absolute Unix time in milliseconds by which commit must begin. */
  deadlineAt?: number;
}

export interface CommittedGeneration {
  generation: number;
  outcomes: Extract<Receipt, { kind: "transferred" }>["outcomes"];
}

export type ProtectedReplacementResult =
  | ({ kind: "committed" } & CommittedGeneration)
  | { kind: "refused"; reason: Extract<Receipt, { kind: "declined" }>["reason"] }
  | { kind: "canceled"; reason: "caller" | "deadline" | "unavailable" | "predecessor_changed" }
  | { kind: "unknown" };

type StageResult =
  | {
      kind: "verified";
      transport: DaemonTransport;
      info: ServerInfoStatusPayload;
      outcomes: CommittedGeneration["outcomes"];
    }
  | Exclude<ProtectedReplacementResult, { kind: "committed" }>;

function matchesCandidate(
  candidate: ServerInfoStatusPayload,
  predecessor: ServerInfoStatusPayload,
): boolean {
  const current = candidate.permissions;
  const prior = predecessor.permissions;
  return (
    candidate.writeAuthority === "candidate" &&
    candidate.features?.writeAuthority === true &&
    candidate.passwordConfigured === true &&
    candidate.serverId === predecessor.serverId &&
    candidate.sourceId === predecessor.sourceId &&
    current !== undefined &&
    prior !== undefined &&
    current.length === prior.length &&
    prior.every((permission) => current.includes(permission))
  );
}

const RECEIPT_WAIT_MS = 1_000;

interface StageOptions {
  transport: DaemonTransport;
  predecessor: ServerInfoStatusPayload;
  hello: WSHelloMessage;
  isProtected: () => boolean;
  deadlineAt: number;
  signal: AbortSignal;
  /** Called synchronously at the last reversible point. */
  startCommit: () => boolean;
  requestId: string;
  grant: string;
  codecs?: readonly FrameCodec[];
  chunking?: boolean;
}

/** Only candidate control frames are consumed here. No call into active client dispatch. */
export function stageProtectedReplacement(options: StageOptions): Promise<StageResult> {
  const { transport, signal } = options;
  return new Promise((resolve) => {
    let finished = false;
    let candidate: ServerInfoStatusPayload | undefined;
    let submitted = false;
    let readback = false;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup: Array<() => void> = [];
    const frames = new FrameTransport({
      get supportsDrain() {
        return transport.supportsDrain;
      },
      get frameBytes() {
        return transport.maxFrameBytes ?? 32 * 1024 * 1024;
      },
      send: (frame) => transport.send(frame),
      onFailure: () => transportFailed(),
      onProtocolError: () => transportFailed(),
      deliver: (frame) => receive(frame),
    });

    const finish = (result: StageResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      frames.close();
      signal.removeEventListener("abort", abort);
      for (const remove of cleanup) remove();
      if (result.kind !== "verified") {
        try {
          transport.close(1000, "Candidate finished");
        } catch {
          // The owning slot still waits for the actual physical close.
        }
      }
      resolve(result);
    };
    const transportFailed = () =>
      finish(submitted ? { kind: "unknown" } : { kind: "canceled", reason: "unavailable" });
    const abort = () => {
      if (!submitted) {
        finish({
          kind: "canceled",
          reason: signal.reason === "predecessor_changed" ? "predecessor_changed" : "caller",
        });
      }
    };
    const send = (frame: string) => {
      try {
        void frames.send(frame).catch(transportFailed);
      } catch {
        transportFailed();
      }
    };
    const commit = JSON.stringify({
      type: "session",
      message: {
        type: "session.write_authority.takeover.request",
        requestId: options.requestId,
        grant: options.grant,
      },
    });
    const deadline = () => finish({ kind: "canceled", reason: "deadline" });
    const commitCandidate = (info: ServerInfoStatusPayload) => {
      if (!options.isProtected() || !matchesCandidate(info, options.predecessor)) {
        finish({ kind: "refused", reason: "ineligible" });
      } else if (signal.aborted) {
        abort();
      } else if (Date.now() >= options.deadlineAt) {
        deadline();
      } else if (!options.startCommit()) {
        finish({ kind: "canceled", reason: "predecessor_changed" });
      } else {
        candidate = info;
        submitted = true;
        frames.enabled = options.chunking === true && info.features?.binaryChunkingV1 === true;
        frames.codec = selectFrameCodec(info.features?.frameCodecs, options.codecs ?? []);
        clearTimeout(timer);
        timer = setTimeout(() => {
          readback = true;
          timer = setTimeout(() => finish({ kind: "unknown" }), RECEIPT_WAIT_MS);
          send(commit);
        }, RECEIPT_WAIT_MS);
        send(commit);
      }
    };
    const receive = (data: unknown) => {
      if (finished || typeof data !== "string") return;
      let frame: { type?: string; message?: { type?: string; payload?: unknown } };
      try {
        frame = JSON.parse(data);
      } catch {
        return;
      }
      if (frame?.type !== "session" || !frame.message) return;
      if (!submitted && frame.message.type === "status") {
        const info = parseServerInfoStatusPayload(frame.message.payload);
        if (info) commitCandidate(info);
        return;
      }
      if (!candidate || frame.message.type !== "session.write_authority.takeover.response") return;
      const receipt = WriteAuthorityTakeoverResponseSchema.safeParse(frame.message);
      if (!receipt.success || receipt.data.payload.requestId !== options.requestId) return;
      const { result } = receipt.data.payload;
      if (result.kind === "transferred") {
        finish({ kind: "verified", transport, info: candidate, outcomes: result.outcomes });
      } else {
        finish(readback ? { kind: "unknown" } : { kind: "refused", reason: result.reason });
      }
    };

    timer = setTimeout(deadline, Math.max(0, options.deadlineAt - Date.now()));
    signal.addEventListener("abort", abort);
    const retain = (remove: () => void) => {
      if (finished) remove();
      else cleanup.push(remove);
    };
    retain(transport.onClose(transportFailed));
    retain(transport.onError(transportFailed));
    retain(
      transport.onMessage((data) => {
        const bytes = asUint8Array(data);
        if (typeof data !== "string" && !bytes) return;
        try {
          return frames.receive(typeof data === "string" ? data : bytes!);
        } catch (error) {
          if (!(error instanceof FrameTransportProtocolError)) throw error;
          transportFailed();
        }
      }),
    );
    retain(
      transport.onOpen(() => {
        if (finished) return;
        if (signal.aborted) abort();
        else if (Date.now() >= options.deadlineAt) deadline();
        else if (options.isProtected()) send(JSON.stringify(options.hello));
        else transportFailed();
      }),
    );
    if (signal.aborted) abort();
  });
}
