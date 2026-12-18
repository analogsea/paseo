import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { fingerprintRequest, MessageReceipts } from "./index.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-requests-"));
  directories.push(directory);
  return { directory, requests: new MessageReceipts(directory) };
}

test("message retries survive reconstruction without submitting twice", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: { text: "hello" },
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
    },
  };
  await Promise.all([requests.send(input), requests.send(input)]);
  await new MessageReceipts(directory).send(input);
  expect(deliveries).toBe(1);
  await requests.send({ ...input, agentId: "another" });
  expect(deliveries).toBe(2);
});

test("ambiguous provider delivery is never blindly replayed after restart", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
      throw new Error("connection lost");
    },
  };
  await expect(requests.send(input)).rejects.toThrow("connection lost");
  await expect(new MessageReceipts(directory).send(input)).rejects.toThrow(
    "agent_request_outcome_unknown",
  );
  expect(deliveries).toBe(1);
});

test("a send that fails before beforeDispatch can be retried with the same message", async () => {
  const { requests, directory } = await fixture();
  let available = false;
  let sends = 0;
  const input = {
    agentId: "agent",
    messageId: "message",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      if (!available) throw new Error("mode change failed");
      await beforeDispatch();
      sends++;
    },
  };
  await expect(requests.send(input)).rejects.toThrow("mode change failed");
  available = true;
  await new MessageReceipts(directory).send(input);
  available = false;
  await requests.send(input);
  expect(sends).toBe(1);
});

test("a send that defers to the queue does not write a completed receipt until complete is called", async () => {
  const { requests, directory } = await fixture();
  let attempts = 0;
  const request = { prompt: "edit" };
  const input = {
    agentId: "agent",
    messageId: "deferred",
    request,
    send: async () => {
      attempts++;
      return "queued" as const;
    },
  };
  await requests.send(input);
  // Retrying before delivery completes is not suppressed by a premature completed receipt.
  await new MessageReceipts(directory).send(input);
  expect(attempts).toBe(2);

  // Once the queue completes delivery, retries observe the completed receipt.
  await requests.complete({
    agentId: "agent",
    messageId: "deferred",
    fingerprint: fingerprintRequest(request),
  });
  await new MessageReceipts(directory).send(input);
  expect(attempts).toBe(2);
});

test("an exact accepted row can reconcile an interrupted receipt without resending", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  let confirmed = false;
  let replayed = 0;
  const input = {
    agentId: "agent",
    messageId: "attachment-choice",
    request: { text: "choice", digest: "an original" },
    recoverPending: async () => confirmed,
    onReplay: () => {
      replayed++;
    },
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
      throw new Error("lost response");
    },
  };
  await expect(requests.send(input)).rejects.toThrow("lost response");
  const fresh = new MessageReceipts(directory);
  await expect(fresh.send(input)).rejects.toThrow("agent_request_outcome_unknown");
  confirmed = true;
  await expect(fresh.send({ ...input, request: { text: "changed" } })).rejects.toThrow(
    "agent_request_key_conflict",
  );
  await fresh.send(input);
  confirmed = false;
  await fresh.send(input);
  expect(deliveries).toBe(1);
  expect(replayed).toBe(2);
});

test("fences a withdrawn request if the queue removal outlives its acknowledgement", async () => {
  const { requests, directory } = await fixture();
  const request = { text: "queued attachment" };
  const fingerprint = fingerprintRequest(request);
  let queued = true;
  const input = { agentId: "agent", messageId: "pending", request };
  await expect(
    requests.withdrawQueued({
      ...input,
      findFingerprint: async () => fingerprint,
      withdraw: async () => {
        queued = false;
        throw new Error("interrupted after removing queue record");
      },
      onFinalizeError: () => {},
    }),
  ).rejects.toThrow("interrupted");
  expect(queued).toBe(false);
  let resent = false;
  await expect(
    new MessageReceipts(directory).accept({
      ...input,
      admit: async () => {
        resent = true;
      },
    }),
  ).rejects.toThrow("agent_request_outcome_unknown");
  expect(resent).toBe(false);
});

test("keeps the queue intact when its newly required withdrawal marker cannot be saved", async () => {
  const { directory } = await fixture();
  const blockedPath = path.join(directory, "file");
  await writeFile(blockedPath, "not a directory");
  let removed = false;
  await expect(
    new MessageReceipts(blockedPath).withdrawQueued({
      agentId: "agent",
      messageId: "keep",
      findFingerprint: async () => fingerprintRequest({ text: "keep" }),
      withdraw: async () => {
        removed = true;
        return { status: "not_found" };
      },
      onFinalizeError: () => {},
    }),
  ).rejects.toThrow();
  expect(removed).toBe(false);
});
