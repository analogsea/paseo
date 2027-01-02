import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { encodeDeterministicPng } from "../support/helpers/assistant-images";
import { expectAgentIdle, expectAgentReadyToInterrupt } from "../support/helpers/agent-stream";
import { expect, test } from "../support/fixtures";
import {
  attachImageFromMenu,
  composerLocator,
  configureComposerInterruptSend,
  configureComposerQueueSend,
  expectAttachmentPill,
  expectComposerDraft,
  submitMessage,
} from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import { openWorkspaceWithAgents, selectWorkspaceAgentTab } from "../support/helpers/archive-tab";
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
      expect(attempts).toMatchObject([
        {
          agentId: session.agentId,
          expectedWorkspaceId: session.workspaceId,
        },
        {
          agentId: session.agentId,
          expectedWorkspaceId: session.workspaceId,
        },
      ]);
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

for (const mode of ["text", "image", "queue"] as const) {
  test(`an outstanding ${mode} send is unconfirmed after reload`, async ({ page }, testInfo) => {
    const seed = await seedMockAgentWorkspace({
      repoPrefix: "restored-send",
      title: "Restored send",
      ...(mode === "queue" && { initialPrompt: "Hold a parity turn until steered or stopped." }),
    });
    const text = "Send this synthetic restored draft";
    const request = "send_agent_message_request";
    const response = "send_agent_message_response";
    try {
      let gate = await installDaemonWebSocketGate(page);
      if (mode === "queue") await configureComposerInterruptSend(page);
      else await configureComposerQueueSend(page);
      await openAgentRoute(page, seed);
      if (mode === "queue") await expectAgentReadyToInterrupt(page);
      else await expectAgentIdle(page);
      if (mode === "image") {
        await attachImageFromMenu(page, {
          name: "restored.png",
          mimeType: "image/png",
          buffer: encodeDeterministicPng(3, 2),
        });
        await expectAttachmentPill(page, "composer-image-attachment-pill");
      }
      gate.holdNextServerMessage(response);
      if (mode === "queue") {
        await composerLocator(page).fill(text);
        await composerLocator(page).press("Control+Enter");
      } else {
        await submitMessage(page, text);
      }
      await gate.waitForHeldServerMessage(response);
      const original = gate.getClientRequests(request);
      expect(original).toHaveLength(1);
      expect(original[0]).toMatchObject({
        agentId: seed.agentId,
        expectedWorkspaceId: seed.workspaceId,
        messageId: expect.any(String),
        ...(mode === "queue" && { activeTurnBehavior: "queue" }),
      });
      expect(gate.getHeldServerMessage(response)?.payload).toMatchObject({
        accepted: true,
        clientMessageId: original[0]?.messageId,
      });
      await expectComposerDraft(page, "");
      if (mode === "queue") {
        await seed.client.sendAgentMessage(seed.agentId, "Release the synthetic turn", {
          activeTurnBehavior: "steer",
        });
      }
      expect((await seed.client.waitForFinish(seed.agentId)).status).toBe("idle");

      // Destroy the document before the original promise times out or gets its receipt.
      await gate.drop();
      gate = await installDaemonWebSocketGate(page);
      await page.reload();
      await expectAgentIdle(page);
      await expectComposerDraft(page, text);
      if (mode === "image") await expectAttachmentPill(page, "composer-image-attachment-pill");
      const explicit = page.getByTestId("composer-send-as-new");
      await expect(explicit).toBeVisible();
      await expect(page.getByTestId("composer-error")).toContainText("may duplicate it");
      await composerLocator(page).press("Enter");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      // Wait for the submit's per-draft transaction to leave the lock before
      // asserting the absence of Send and attachment upload frames.
      await page.evaluate(
        (key) => navigator.locks.request(key, () => {}),
        `paseo-draft-send:agent:${getServerId()}:${seed.agentId}`,
      );
      expect(gate.getClientRequests(request)).toHaveLength(0);
      expect(gate.getClientRequestCount("file.upload.request")).toBe(0);
      await expectComposerDraft(page, text);
      await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(1);

      await explicit.click();
      await gate.waitForServerMessage(response, 1);
      await expectComposerDraft(page, "");
      const replacement = gate.getClientRequests(request);
      expect(replacement).toHaveLength(1);
      expect(replacement[0]).toMatchObject({
        agentId: seed.agentId,
        expectedWorkspaceId: seed.workspaceId,
        messageId: expect.any(String),
      });
      expect(replacement[0]?.messageId).not.toBe(original[0]?.messageId);
      if (mode === "image") expect(gate.getClientRequestCount("file.upload.request")).toBe(1);
      await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(2);
      await testInfo.attach("original and deliberately replaced send", {
        body: JSON.stringify({ original, replacement }),
        contentType: "application/json",
      });
    } finally {
      await seed.cleanup();
    }
  });
}

test("a matching late receipt clears the restored editor after a same-document remount", async ({
  page,
}) => {
  const parent = await seedMockAgentWorkspace({
    repoPrefix: "restored-send-live-remount",
    title: "Parent with a separate draft",
  });
  const text = "Previously sent while the editor remounts";
  const response = "send_agent_message_response";
  try {
    const agent = await parent.client.createAgent({
      provider: "mock",
      model: "e2e-fast-stream",
      modeId: "load-test",
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      title: "Remount before receipt",
      initialPrompt: "Hold a parity turn until steered or stopped.",
    });
    const labelsClient = parent.client as typeof parent.client & Pick<DaemonClient, "updateAgent">;
    await labelsClient.updateAgent(agent.id, {
      labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
    });
    const gate = await installDaemonWebSocketGate(page);
    await configureComposerQueueSend(page);
    await openWorkspaceWithAgents(page, [
      {
        id: parent.agentId,
        cwd: parent.cwd,
        workspaceId: parent.workspaceId,
        title: "Parent with a separate draft",
      },
      {
        id: agent.id,
        cwd: parent.cwd,
        workspaceId: parent.workspaceId,
        title: "Remount before receipt",
      },
    ]);
    await selectWorkspaceAgentTab(page, parent.agentId);
    await composerLocator(page).fill("Parent draft remains separate");
    await selectWorkspaceAgentTab(page, agent.id);
    await expectAgentReadyToInterrupt(page);
    const firstEditor = await composerLocator(page).elementHandle();
    let replacementSockets = 0;
    page.on("websocket", () => replacementSockets++);
    gate.holdNextServerMessage(response);
    await submitMessage(page, text);
    await gate.waitForHeldServerMessage(response);
    const held = gate.getHeldServerMessage(response)?.payload;
    expect(held).toMatchObject({ accepted: true, deliveryStatus: "queued" });
    await expectComposerDraft(page, "");

    const childTab = page.getByTestId(`workspace-tab-agent_${agent.id}`);
    await childTab.click({ button: "right" });
    await page.getByTestId(`workspace-tab-context-agent_${agent.id}-close`).click();
    await expect(childTab).toHaveCount(0);
    await expectComposerDraft(page, "Parent draft remains separate");
    await page
      .getByTestId("workspace-pane-main")
      .getByTestId("workspace-new-tab-button")
      .filter({ visible: true })
      .first()
      .click();
    await page.getByTestId("workspace-new-tab-menu-reopen-closed").click();
    await expectComposerDraft(page, text);
    expect(await firstEditor?.evaluate((editor) => editor.isConnected)).toBe(false);
    expect(replacementSockets).toBe(0);
    expect(gate.getHeldServerMessage(response)?.payload).toEqual(held);
    await expect(page.getByTestId("composer-send-as-new")).toBeVisible();

    gate.releaseHeldServerMessage(response);
    await page.evaluate(
      (key) => navigator.locks.request(key, () => {}),
      `paseo-draft-send:agent:${getServerId()}:${agent.id}`,
    );
    await expectComposerDraft(page, "");
    await expect(page.getByTestId("composer-send-as-new")).toHaveCount(0);
    await composerLocator(page).press("Enter");
    expect(gate.getClientRequests("send_agent_message_request")).toHaveLength(1);

    await parent.client.sendAgentMessage(agent.id, "Release the synthetic turn", {
      activeTurnBehavior: "steer",
    });
    expect((await parent.client.waitForFinish(agent.id)).status).toBe("idle");
    await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(1);
    await selectWorkspaceAgentTab(page, parent.agentId);
    await expectComposerDraft(page, "Parent draft remains separate");
  } finally {
    await parent.cleanup();
  }
});

test("a late send receipt leaves an identical newer draft untouched", async ({ page }) => {
  const seed = await seedMockAgentWorkspace({
    repoPrefix: "restored-send-next-draft",
    title: "Next draft while sending",
  });
  const text = "Repeated synthetic text";
  const request = "send_agent_message_request";
  const response = "send_agent_message_response";
  try {
    const gate = await installDaemonWebSocketGate(page);
    await configureComposerQueueSend(page);
    await openAgentRoute(page, seed);
    await expectAgentIdle(page);
    gate.holdNextServerMessage(response);
    await submitMessage(page, text);
    await gate.waitForHeldServerMessage(response);
    await expectComposerDraft(page, "");
    await composerLocator(page).pressSequentially(text);
    await expectComposerDraft(page, text);
    gate.releaseHeldServerMessage(response);
    await page.evaluate(
      (key) => navigator.locks.request(key, () => {}),
      `paseo-draft-send:agent:${getServerId()}:${seed.agentId}`,
    );
    await expectComposerDraft(page, text);
    expect(gate.getClientRequests(request)).toHaveLength(1);
    await expectAgentIdle(page);
    await composerLocator(page).press("Enter");
    await gate.waitForServerMessage(response, 2);
    const attempts = gate.getClientRequests(request);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.messageId).not.toBe(attempts[0]?.messageId);
    await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(2);
  } finally {
    await seed.cleanup();
  }
});

test("failed write-ahead storage leaves text editable and emits no Send", async ({ page }) => {
  const seed = await seedMockAgentWorkspace({
    repoPrefix: "restored-send-storage",
    title: "Send storage failure",
  });
  const request = "send_agent_message_request";
  try {
    const gate = await installDaemonWebSocketGate(page);
    await configureComposerQueueSend(page);
    await openAgentRoute(page, seed);
    await expectAgentIdle(page);
    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("paseo-draft-send:")) throw new Error("Test storage fault");
        return setItem.call(this, key, value);
      };
      window.addEventListener(
        "test-restore-draft-storage",
        () => {
          Storage.prototype.setItem = setItem;
        },
        { once: true },
      );
    });
    await submitMessage(page, "First draft with unavailable storage");
    await expect(page.getByTestId("composer-error")).toContainText(
      "could not save the send attempt",
    );
    await expectComposerDraft(page, "First draft with unavailable storage");
    expect(gate.getClientRequests(request)).toHaveLength(0);

    await page.evaluate(() => window.dispatchEvent(new Event("test-restore-draft-storage")));
    await submitMessage(page, "Edited draft after storage recovery");
    await gate.waitForServerMessage("send_agent_message_response", 1);
    await expectComposerDraft(page, "");
    expect(gate.getClientRequests(request)).toHaveLength(1);
  } finally {
    await seed.cleanup();
  }
});
