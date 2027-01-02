import { describe, expect, it, vi } from "vitest";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import {
  garbageCollectAttachments,
  persistAttachmentFromBytes,
  readAttachmentBytes,
} from "@/attachments/service";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import type { UserComposerAttachment } from "@/attachments/types";
import type { SendBehavior } from "./input/state";
import {
  submitAgentInput,
  type AgentInputSubmitActionInput,
  type ComposerSendRetry,
} from "./submit";

function createDeferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

describe("submitAgentInput", () => {
  it.each([
    "retry",
    "edit back",
    "new text",
    "new attachment",
    "another host",
    "another chat",
  ] as const)("keeps the restored send identity only for the same intent (%s)", async (change) => {
    const slot: ComposerSendRetry = { current: null };
    let revision = 0;
    let message = "hello";
    let attachments = ["original.png"];
    const send = vi.fn<AgentInputSubmitActionInput<string>["submitMessage"]>();
    send.mockImplementationOnce(async ({ attempt }) => {
      // The delivery began after image preparation, but its receipt was lost.
      if (!attempt) throw new Error("Expected a send attempt");
      attempt.preparedImages = {};
      throw new Error("No response");
    });
    send.mockResolvedValue(undefined);
    const queue = vi
      .fn<AgentInputSubmitActionInput<string>["queueMessage"]>()
      .mockResolvedValue(undefined);
    const setUserInput = (next: string) => {
      message = next;
      revision++;
    };
    const setAttachments = (next: string[]) => {
      attachments = next;
      revision++;
    };
    const submit = (scope: string, isAgentRunning = false) =>
      submitAgentInput({
        message,
        attachments,
        isAgentRunning,
        canSubmit: true,
        retry: { scope, slot, preference: "queue", defaultQueues: true },
        queueMessage: queue,
        submitMessage: send,
        getDraftRevision: () => revision,
        clearDraft: () => {
          setUserInput("");
          setAttachments([]);
        },
        setUserInput,
        setAttachments,
        setSendError: vi.fn(),
        setIsProcessing: vi.fn(),
      });

    expect(await submit("host:chat")).toBe("failed");
    expect(message).toBe("hello");
    expect(attachments).toEqual(["original.png"]);
    expect(send).toHaveBeenCalledTimes(1);
    const firstId = send.mock.calls[0]?.[0].attempt?.messageId;
    expect(firstId).toBeTruthy();

    if (change === "edit back") {
      setUserInput("");
      setUserInput("hello");
    }
    if (change === "new text") setUserInput("changed prompt");
    // Workspace attachments can change independently of the input's draft revision.
    if (change === "new attachment") attachments = ["changed.png"];
    let scope = "host:chat";
    if (change === "another host") scope = "other:chat";
    if (change === "another chat") scope = "host:next";
    expect(await submit(scope, change === "retry")).toBe("submitted");
    expect(queue).not.toHaveBeenCalled();
    const nextId = send.mock.calls[1]?.[0].attempt?.messageId;
    if (change === "retry") {
      expect(nextId).toBe(firstId);
    } else {
      expect(nextId).toBeTruthy();
      expect(nextId).not.toBe(firstId);
    }
    setUserInput("hello");
    setAttachments(["original.png"]);
    expect(await submit("host:chat")).toBe("submitted");
    expect(send.mock.calls[2]?.[0].attempt?.messageId).not.toBe(firstId);
  });

  interface SendAction {
    preference: SendBehavior;
    running: boolean;
    forceSend?: boolean;
  }

  const defaultQueue = { preference: "queue", running: true } satisfies SendAction;
  const alternateQueue = { preference: "interrupt", running: true } satisfies SendAction;
  it.each<{
    name: string;
    first: SendAction;
    next: SendAction;
    retry: boolean;
    expected: "queued" | "submitted";
  }>([
    {
      name: "choosing Queue under a different preference",
      first: defaultQueue,
      next: alternateQueue,
      retry: true,
      expected: "queued",
    },
    {
      name: "changing the preference to Steer",
      first: defaultQueue,
      next: { preference: "steer", running: true, forceSend: true },
      retry: false,
      expected: "submitted",
    },
    {
      name: "choosing alternate Steer",
      first: defaultQueue,
      next: { ...defaultQueue, forceSend: true },
      retry: false,
      expected: "submitted",
    },
    {
      name: "using the default after a queued turn goes idle",
      first: alternateQueue,
      next: { ...alternateQueue, running: false },
      retry: true,
      expected: "queued",
    },
  ])(
    "keeps send identity only when retrying its route ($name)",
    async ({ first, next, retry, expected }) => {
      const slot: ComposerSendRetry = { current: null };
      let revision = 0;
      const deliver = vi.fn<AgentInputSubmitActionInput<string>["submitMessage"]>();
      deliver.mockImplementationOnce(async ({ attempt }) => {
        if (!attempt) throw new Error("Expected a send attempt");
        attempt.preparedImages = {};
        throw new Error("No response");
      });
      deliver.mockResolvedValue(undefined);
      const submit = (action: SendAction) =>
        submitAgentInput({
          message: "hello",
          attachments: [],
          isAgentRunning: action.running,
          forceSend: action.forceSend,
          canSubmit: true,
          retry: {
            scope: "host:chat",
            slot,
            preference: action.preference,
            defaultQueues: action.preference === "queue",
          },
          submitMessage: deliver,
          queueMessage: deliver,
          getDraftRevision: () => revision,
          clearDraft: () => {},
          setUserInput: () => {
            revision++;
          },
          setAttachments: () => {},
          setSendError: () => {},
          setIsProcessing: () => {},
        });

      expect(await submit(first)).toBe("failed");
      expect(await submit(next)).toBe(expected);
      expect(deliver).toHaveBeenCalledTimes(2);
      const [initial, repeat] = deliver.mock.calls.map(([input]) => input.attempt?.messageId);
      expect(initial).toBeTruthy();
      expect(repeat).toBeTruthy();
      expect(repeat === initial).toBe(retry);
    },
  );

  it("clears the composer before an in-flight submit resolves", async () => {
    const deferred = createDeferredPromise<void>();
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      await deferred.promise;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    const submitPromise = submitAgentInput({
      message: "  hello world  ",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage,
      submitMessage,
      getDraftRevision: () => 0,
      clearDraft,
      setUserInput,
      setAttachments,
      setSendError,
      setIsProcessing,
    });

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "hello world",
      attachments: [],
    });
    expect(setUserInput).toHaveBeenCalledWith("");
    expect(setAttachments).toHaveBeenCalledWith([]);
    expect(setSendError).toHaveBeenCalledWith(null);
    expect(setIsProcessing).toHaveBeenCalledWith(true);
    expect(clearDraft).not.toHaveBeenCalled();

    deferred.resolve();

    await expect(submitPromise).resolves.toBe("submitted");
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  it.each([
    { delivery: "send", outcome: "failed" },
    { delivery: "send", outcome: "submitted" },
    { delivery: "queue", outcome: "failed" },
    { delivery: "queue", outcome: "queued" },
  ] as const)(
    "preserves edits made while a $delivery is pending ($outcome)",
    async ({ delivery, outcome }) => {
      let revision = 0;
      let text = "first message";
      let attachments = ["first.txt"];
      const slot: ComposerSendRetry = { current: null };
      const setUserInput = (next: string) => {
        text = next;
        revision++;
      };
      const setAttachments = (next: string[]) => {
        attachments = next;
        revision++;
      };
      const deferred = createDeferredPromise<void>();
      const deliver: AgentInputSubmitActionInput<string>["submitMessage"] = ({ attempt }) => {
        if (!attempt) throw new Error("Expected a send attempt");
        attempt.preparedImages = {};
        return deferred.promise;
      };
      const result = submitAgentInput({
        message: text,
        attachments,
        isAgentRunning: delivery === "queue",
        canSubmit: true,
        retry: { scope: "host:chat", slot, preference: "queue", defaultQueues: true },
        queueMessage: deliver,
        submitMessage: deliver,
        clearDraft: () => {
          setUserInput("");
          setAttachments([]);
        },
        setUserInput,
        setAttachments,
        getDraftRevision: () => revision,
        setSendError: vi.fn(),
        setIsProcessing: vi.fn(),
      });
      setUserInput("follow-up");
      setAttachments(["second.txt"]);
      if (outcome === "failed") deferred.reject(new Error("offline"));
      else deferred.resolve();
      expect(await result).toBe(outcome);
      expect(text).toBe("follow-up");
      expect(attachments).toEqual(["second.txt"]);
      expect(slot.current).toBeNull();
    },
  );

  it("preserves the composer before an in-flight submit resolves when requested", async () => {
    const deferred = createDeferredPromise<void>();
    const attachments = [{ id: "img-1" }];
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      await deferred.promise;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    const submitPromise = submitAgentInput({
      message: "  keep me  ",
      attachments,
      submitBehavior: "preserve-and-lock",
      isAgentRunning: false,
      canSubmit: true,
      queueMessage,
      submitMessage,
      getDraftRevision: () => 0,
      clearDraft,
      setUserInput,
      setAttachments,
      setSendError,
      setIsProcessing,
    });

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "keep me",
      attachments,
    });
    expect(setUserInput).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
    expect(setSendError).toHaveBeenCalledWith(null);
    expect(setIsProcessing).toHaveBeenCalledWith(true);
    expect(clearDraft).not.toHaveBeenCalled();

    deferred.resolve();

    await expect(submitPromise).resolves.toBe("submitted");
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  function queueingComposer(queueMessage: () => Promise<void>) {
    const composer = {
      text: "  queued message  ",
      attachments: [{ id: "img-1" }],
      error: null as string | null,
      draft: "active",
      isProcessing: false,
    };
    const sent: string[] = [];
    const submit = () =>
      submitAgentInput({
        message: composer.text,
        attachments: composer.attachments,
        isAgentRunning: true,
        canSubmit: true,
        queueMessage,
        submitMessage: async ({ message }) => {
          sent.push(message);
        },
        getDraftRevision: () => 0,
        clearDraft: (lifecycle) => {
          composer.draft = lifecycle;
        },
        setUserInput: (text) => {
          composer.text = text;
        },
        setAttachments: (attachments) => {
          composer.attachments = attachments;
        },
        setSendError: (message) => {
          composer.error = message;
        },
        setIsProcessing: (isProcessing) => {
          composer.isProcessing = isProcessing;
        },
      });
    return { composer, sent, submit };
  }

  it("queues while the agent is running and stays busy until the host accepts", async () => {
    const accepted = createDeferredPromise<void>();
    const { composer, sent, submit } = queueingComposer(() => accepted.promise);

    const result = submit();

    expect(composer).toMatchObject({ text: "", attachments: [], isProcessing: true });
    accepted.resolve();
    await expect(result).resolves.toBe("queued");
    expect(composer).toMatchObject({ draft: "sent", isProcessing: false, error: null });
    expect(sent).toEqual([]);
  });

  it("restores the composer when the host does not accept a queued message", async () => {
    const { composer, submit } = queueingComposer(async () => {
      throw new Error("Host disconnected");
    });

    await expect(submit()).resolves.toBe("failed");

    expect(composer).toEqual({
      text: "queued message",
      attachments: [{ id: "img-1" }],
      error: "Host disconnected",
      draft: "active",
      isProcessing: false,
    });
  });

  it("restores the composer when submit fails", async () => {
    const submitError = new Error("No host selected");
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      throw submitError;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();
    const onSubmitError = vi.fn();
    const attachments = [{ id: "img-1" }];

    await expect(
      submitAgentInput({
        message: "  hello world  ",
        attachments,
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        getDraftRevision: () => 0,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
        onSubmitError,
      }),
    ).resolves.toBe("failed");

    expect(onSubmitError).toHaveBeenCalledWith(submitError);
    expect(setUserInput).toHaveBeenNthCalledWith(1, "");
    expect(setUserInput).toHaveBeenNthCalledWith(2, "hello world");
    expect(setAttachments).toHaveBeenNthCalledWith(1, []);
    expect(setAttachments).toHaveBeenNthCalledWith(2, attachments);
    expect(setSendError).toHaveBeenNthCalledWith(1, null);
    expect(setSendError).toHaveBeenNthCalledWith(2, "No host selected");
    expect(setIsProcessing).toHaveBeenNthCalledWith(1, true);
    expect(setIsProcessing).toHaveBeenNthCalledWith(2, false);
    expect(clearDraft).not.toHaveBeenCalled();
  });

  it("restores a steered active-turn draft after an ambiguous immediate-send error", async () => {
    const error = new Error("connection lost after delivery");
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "  steer this turn  ",
        attachments: [{ id: "img-1" }],
        forceSend: true,
        isAgentRunning: true,
        canSubmit: true,
        queueMessage: vi.fn(),
        submitMessage: async () => {
          throw error;
        },
        getDraftRevision: () => 0,
        clearDraft: vi.fn(),
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
      }),
    ).resolves.toBe("failed");

    expect(setUserInput).toHaveBeenNthCalledWith(1, "");
    expect(setUserInput).toHaveBeenNthCalledWith(2, "steer this turn");
    expect(setAttachments).toHaveBeenNthCalledWith(1, []);
    expect(setAttachments).toHaveBeenNthCalledWith(2, [{ id: "img-1" }]);
    expect(setSendError).toHaveBeenLastCalledWith("connection lost after delivery");
  });

  it("submits when empty submit is explicitly allowed", async () => {
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {});
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "   ",
        attachments: [],
        allowEmptySubmit: true,
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        getDraftRevision: () => 0,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
      }),
    ).resolves.toBe("submitted");

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "",
      attachments: [],
    });
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  it("keeps queued image files on disk when draft clearing schedules GC and restores them intact if queueing fails", async () => {
    const fileSystem = createTestAttachmentFileSystem();
    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "attachments",
      fileSystem,
      resolvePreviewUrl: async (attachment) => attachment.storageKey,
    });
    __setAttachmentStoreForTests(store);

    try {
      const first = await persistAttachmentFromBytes({
        id: "queued-1",
        bytes: new Uint8Array([10, 20]),
        mimeType: "image/png",
      });
      const second = await persistAttachmentFromBytes({
        id: "queued-2",
        bytes: new Uint8Array([30, 40]),
        mimeType: "image/png",
      });

      let draftAttachments: UserComposerAttachment[] = [
        { kind: "image", metadata: first },
        { kind: "image", metadata: second },
      ];
      let revision = 0;
      const pendingGcs: Promise<void>[] = [];
      const runScheduledGc = async () => {
        await Promise.resolve();
        const referencedIds = new Set<string>();
        for (const entry of draftAttachments) {
          if (entry.kind === "image") {
            referencedIds.add(entry.metadata.id);
          }
        }
        await garbageCollectAttachments({ referencedIds });
      };
      const scheduleGc = () => {
        pendingGcs.push(runScheduledGc());
      };

      const result = await submitAgentInput<UserComposerAttachment>({
        message: "queued follow-up",
        attachments: draftAttachments,
        isAgentRunning: true,
        canSubmit: true,
        queueMessage: async ({ attachments }) => {
          // Yield to let the microtask GC triggered by setAttachments([]) run before reads.
          await Promise.all(pendingGcs);
          for (const attachment of attachments) {
            if (attachment.kind === "image") {
              await readAttachmentBytes(attachment.metadata);
            }
          }
          throw new Error("Host disconnected");
        },
        submitMessage: vi.fn(),
        getDraftRevision: () => revision,
        clearDraft: vi.fn(),
        setUserInput: vi.fn(),
        setAttachments: (next) => {
          draftAttachments = next;
          revision += 1;
          scheduleGc();
        },
        setSendError: vi.fn(),
        setIsProcessing: vi.fn(),
      });

      await Promise.all(pendingGcs);

      expect(result).toBe("failed");
      expect(draftAttachments).toHaveLength(2);
      await expect(readAttachmentBytes(first)).resolves.toEqual(new Uint8Array([10, 20]));
      await expect(readAttachmentBytes(second)).resolves.toEqual(new Uint8Array([30, 40]));
    } finally {
      __setAttachmentStoreForTests(null);
    }
  });

  it("releases queued image holds after a successful queue submission so unreferenced files can be collected", async () => {
    const fileSystem = createTestAttachmentFileSystem();
    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "attachments",
      fileSystem,
      resolvePreviewUrl: async (attachment) => attachment.storageKey,
    });
    __setAttachmentStoreForTests(store);

    try {
      const image = await persistAttachmentFromBytes({
        id: "queued-success",
        bytes: new Uint8Array([7, 8, 9]),
        mimeType: "image/png",
      });
      let draftAttachments: UserComposerAttachment[] = [{ kind: "image", metadata: image }];
      let revision = 0;

      const result = await submitAgentInput<UserComposerAttachment>({
        message: "queued ok",
        attachments: draftAttachments,
        isAgentRunning: true,
        canSubmit: true,
        queueMessage: async () => {
          await garbageCollectAttachments({ referencedIds: new Set() });
          await expect(readAttachmentBytes(image)).resolves.toEqual(new Uint8Array([7, 8, 9]));
        },
        submitMessage: vi.fn(),
        getDraftRevision: () => revision,
        clearDraft: vi.fn(),
        setUserInput: vi.fn(),
        setAttachments: (next) => {
          draftAttachments = next;
          revision += 1;
        },
        setSendError: vi.fn(),
        setIsProcessing: vi.fn(),
      });

      expect(result).toBe("queued");
      await garbageCollectAttachments({ referencedIds: new Set() });
      expect(fileSystem.files.size).toBe(0);
    } finally {
      __setAttachmentStoreForTests(null);
    }
  });
});
