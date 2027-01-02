import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { encodeDeterministicPng } from "../support/helpers/assistant-images";
import { expectAgentIdle, expectAgentReadyToInterrupt } from "../support/helpers/agent-stream";
import { expect, test } from "../support/fixtures";
import {
  attachImageFromMenu,
  composerLocator,
  configureComposerQueueSend,
  expectAttachmentPill,
  expectComposerDraft,
  submitMessage,
} from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  expectReconnectingToastGone,
  expectReconnectingToastVisible,
} from "../support/helpers/workspace-ui";

test.use({
  e2eDaemonConfig: {
    version: 1,
    daemon: { relay: { enabled: false } },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false } },
  },
});

for (const mode of ["late receipt", "image across reconnect", "queued send goes idle"] as const) {
  test(`an explicit retry uses the original send identity (${mode})`, async ({
    page,
  }, testInfo) => {
    const holdingPrompt = "Hold a parity turn until steered or stopped.";
    const queued = mode === "queued send goes idle";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-send-retry",
      title: "Composer send retry",
      ...(queued && { initialPrompt: holdingPrompt }),
    });
    const client = session.client as typeof session.client &
      Pick<DaemonClient, "fetchAgentTimeline">;
    try {
      const gate = await installDaemonWebSocketGate(page);
      const text = "Send this synthetic prompt";
      const request = "send_agent_message_request";
      const response = "send_agent_message_response";
      await configureComposerQueueSend(page);
      await openAgentRoute(page, session);
      if (queued) {
        await expectAgentReadyToInterrupt(page);
      } else {
        await expectAgentIdle(page);
      }
      if (mode === "image across reconnect") {
        await attachImageFromMenu(page, {
          name: "retry.png",
          mimeType: "image/png",
          buffer: encodeDeterministicPng(3, 2),
        });
        await expectAttachmentPill(page, "composer-image-attachment-pill");
      }
      await page.evaluate(() => {
        const timers: Window = window;
        const setTimeout = timers.setTimeout;
        let expire: (() => void) | undefined;
        // Keep Playwright, reconnect and the daemon on their normal clocks.
        timers.setTimeout = (handler, delay, ...args) => {
          const timer = setTimeout(handler, delay, ...args);
          if (delay === 150_000 && typeof handler === "function") {
            expire = () => {
              timers.clearTimeout(timer);
              handler(...args);
            };
          }
          return timer;
        };
        window.addEventListener(
          "test-expire-composer-send",
          () => {
            timers.setTimeout = setTimeout;
            if (!expire) throw new Error("The send deadline was never armed");
            expire();
          },
          { once: true },
        );
      });
      gate.holdNextServerMessage(response);
      await submitMessage(page, text);
      await gate.waitForHeldServerMessage(response);
      const heldReceipt = gate.getHeldServerMessage(response)?.payload;
      expect(heldReceipt).toMatchObject({ accepted: true, requestId: expect.any(String) });
      await page.evaluate(() => window.dispatchEvent(new Event("test-expire-composer-send")));
      await expectComposerDraft(page, text);
      if (queued) {
        expect(heldReceipt).toMatchObject({ deliveryStatus: "queued" });
        await client.sendAgentMessage(session.agentId, "Release the synthetic turn", {
          activeTurnBehavior: "steer",
        });
        await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(1);
      }
      const outcome = await session.client.waitForFinish(session.agentId);
      expect(outcome.status).toBe("idle");
      gate.releaseHeldServerMessage(response);
      if (mode === "image across reconnect") {
        await gate.drop();
        await gate.waitForBlockedConnection();
        await expectReconnectingToastVisible(page);
        gate.restoreFresh();
        await expectReconnectingToastGone(page);
      }
      await expectAgentIdle(page);
      await expectComposerDraft(page, text);
      if (mode === "image across reconnect") {
        await expectAttachmentPill(page, "composer-image-attachment-pill");
      }
      expect(gate.getClientRequests(request)).toHaveLength(1);

      // Enter directly: refilling would be a new draft edit.
      gate.holdNextServerMessage(response);
      await composerLocator(page).press("Enter");
      await gate.waitForHeldServerMessage(response);
      const retryReceipt = gate.getHeldServerMessage(response)?.payload;
      gate.releaseHeldServerMessage(response);
      await expectComposerDraft(page, "");
      const attempts = gate.getClientRequests(request);
      expect((await session.client.waitForFinish(session.agentId)).status).toBe("idle");
      const timeline = await client.fetchAgentTimeline(session.agentId, {
        direction: "tail",
      });
      const submitted = timeline.entries.filter(
        ({ item }) => item.type === "user_message" && item.text === text,
      );
      const holdingTurnId = timeline.entries.find(
        ({ item }) => item.type === "user_message" && item.text === holdingPrompt,
      )?.turnId;
      const providerTurns = [
        ...new Set(
          timeline.entries
            .filter(
              ({ item, turnId }) => item.type === "assistant_message" && turnId !== holdingTurnId,
            )
            .map(({ turnId }) => turnId),
        ),
      ];
      const uploads = gate.getClientRequestCount("file.upload.request");
      await testInfo.attach("send attempts and daemon timeline", {
        body: JSON.stringify(
          { attempts, heldReceipt, retryReceipt, submitted, providerTurns, uploads },
          null,
          2,
        ),
        contentType: "application/json",
      });
      expect(submitted).toHaveLength(1);
      expect(providerTurns).toEqual([submitted[0]?.turnId]);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.messageId).toBeTruthy();
      expect(attempts[1]?.messageId).toBe(attempts[0]?.messageId);
      if (queued) {
        expect(attempts.map(({ activeTurnBehavior }) => activeTurnBehavior)).toEqual([
          "queue",
          "queue",
        ]);
      }
      expect(retryReceipt).toMatchObject({
        accepted: true,
        replayed: true,
        clientMessageId: attempts[0]?.messageId,
        requestId: expect.any(String),
      });
      expect(retryReceipt).not.toMatchObject({
        requestId: (heldReceipt as { requestId: string }).requestId,
      });
      if (mode === "image across reconnect") expect(uploads).toBe(1);
      await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(1);

      await submitMessage(page, text);
      await gate.waitForServerMessage(response, 3);
      const nextAttempt = gate.getClientRequests(request)[2];
      expect(nextAttempt?.messageId).toBeTruthy();
      expect(nextAttempt?.messageId).not.toBe(attempts[0]?.messageId);
      expect((await session.client.waitForFinish(session.agentId)).status).toBe("idle");
      const final = await client.fetchAgentTimeline(session.agentId, { direction: "tail" });
      const prompts = final.entries.filter(
        ({ item }) => item.type === "user_message" && item.text === text,
      );
      expect(prompts).toHaveLength(2);
      expect(new Set(prompts.map(({ turnId }) => turnId)).size).toBe(2);
    } finally {
      await session.cleanup();
    }
  });
}
