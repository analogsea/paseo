import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  allowPermission,
  denyPermission,
  waitForPermissionPrompt,
} from "../support/helpers/permissions";
import {
  expectReconnectingToastGone,
  expectReconnectingToastVisible,
} from "../support/helpers/workspace-ui";

const legacyRequest = "agent_permission_response";
const legacyReceipt = "agent_permission_resolved";
const attemptRequest = "agent.permission.respond.request";
const attemptReceipt = "agent.permission.respond.response";

test.use({
  e2eDaemonConfig: {
    version: 1,
    daemon: { relay: { enabled: false } },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false } },
  },
});

async function armPermissionDeadline(page: Page): Promise<void> {
  await page.evaluate(() => {
    const timers: Window = window;
    const setTimeout = timers.setTimeout;
    let expire: (() => void) | undefined;
    timers.setTimeout = (handler, delay, ...args) => {
      const timer = setTimeout(handler, delay, ...args);
      if (delay === 15_000 && typeof handler === "function") {
        expire = () => {
          timers.clearTimeout(timer);
          handler(...args);
        };
      }
      return timer;
    };
    window.addEventListener(
      "test-expire-permission-receipt",
      () => {
        timers.setTimeout = setTimeout;
        if (!expire) throw new Error("The permission receipt deadline was never armed");
        expire();
      },
      { once: true },
    );
  });
}

async function afterBrowserTurn(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    await nextFrame();
    await nextFrame();
  });
}

test("a late Allow receipt cannot complete the Deny currently awaiting a reply", async ({
  page,
}, testInfo) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "permission-attempt",
    title: "Permission attempt",
    initialPrompt: "Emit a synthetic plan approval",
  });
  try {
    const gate = await installDaemonWebSocketGate(page);
    await openAgentRoute(page, session);
    await waitForPermissionPrompt(page);
    const deny = page.getByTestId("permission-request-deny").first();
    await expect(deny).toBeEnabled();

    // Keep the last pending card displayed while holding the action replies.
    gate.setAgentStreamSuppressed(true);
    gate.setServerMessageSuppressed("agent_update", true);
    gate.setServerMessageSuppressed("agent_status", true);
    gate.setServerMessageSuppressed(legacyReceipt, true);
    gate.holdNextServerMessage(legacyReceipt);
    gate.holdNextServerMessage(attemptReceipt);
    await armPermissionDeadline(page);
    await allowPermission(page);
    await expect
      .poll(
        () =>
          gate.getClientRequestCount(attemptRequest) + gate.getClientRequestCount(legacyRequest),
      )
      .toBe(1);
    const correlated = gate.getClientRequestCount(attemptRequest) === 1;
    const requestType = correlated ? attemptRequest : legacyRequest;
    const firstReceiptType = correlated ? attemptReceipt : legacyReceipt;
    await gate.waitForHeldServerMessage(firstReceiptType);
    const lateAllow = gate.getHeldServerMessage(firstReceiptType)?.payload;
    expect(lateAllow).toMatchObject({ resolution: { behavior: "allow" } });

    await page.evaluate(() => window.dispatchEvent(new Event("test-expire-permission-receipt")));
    await expect(deny).toBeEnabled();
    expect(gate.getClientRequests(requestType)).toHaveLength(1);

    gate.holdNextServerMessage("rpc_error");
    if (!correlated) gate.holdNextServerMessage(legacyReceipt);
    await denyPermission(page);
    const secondReceiptType = correlated ? "rpc_error" : legacyReceipt;
    await gate.waitForServerMessage(secondReceiptType, correlated ? 1 : 2);
    const requests = gate.getClientRequests(requestType);
    await testInfo.attach("permission requests and late reply", {
      body: JSON.stringify({ requestType, requests, lateAllow }, null, 2),
      contentType: "application/json",
    });
    expect(requests).toHaveLength(2);
    if (correlated) {
      expect(requests[0]?.permissionId).toEqual(requests[1]?.permissionId);
      expect(requests[0]?.requestId).not.toEqual(requests[1]?.requestId);
      expect(lateAllow).toMatchObject({ requestId: requests[0]?.requestId });
    }

    gate.releaseHeldServerMessage(firstReceiptType);
    await afterBrowserTurn(page);
    await expect(deny).toBeDisabled();

    expect(gate.getHeldServerMessage("rpc_error")?.payload).toMatchObject({
      requestId: requests[1]?.requestId,
      code: "handler_error",
      error: "Request failed: Permission request is no longer pending",
    });
    gate.releaseHeldServerMessage("rpc_error");
    await expect(deny).toBeEnabled();
    await expect(page.getByTestId("permission-response-error")).toHaveText(
      "Request failed: Permission request is no longer pending",
    );
    expect((await session.client.waitForFinish(session.agentId)).status).toBe("idle");
  } finally {
    await session.cleanup();
  }
});

test("legacy Allow keeps the card pending until the daemon state reconciles", async ({ page }) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "permission-legacy-",
    title: "Legacy permission attempt",
    initialPrompt: "Emit a synthetic plan approval",
  });
  try {
    const gate = await installDaemonWebSocketGate(page, { stripPermissionResponseAttempts: true });
    await openAgentRoute(page, session);
    await waitForPermissionPrompt(page);
    const deny = page.getByTestId("permission-request-deny").first();
    gate.setAgentStreamSuppressed(true);
    for (const type of ["agent_update", "agent_status", legacyReceipt]) {
      gate.setServerMessageSuppressed(type, true);
    }
    gate.holdNextServerMessage(legacyReceipt);
    await allowPermission(page);
    await gate.waitForHeldServerMessage(legacyReceipt);
    await expect(deny).toBeDisabled();
    expect(gate.getClientRequests(legacyRequest)).toHaveLength(1);
    expect(gate.getClientRequests(attemptRequest)).toHaveLength(0);

    const reads = gate.getClientRequestCount("fetch_agent_request");
    gate.holdNextServerMessage("fetch_agent_response");
    gate.releaseHeldServerMessage(legacyReceipt);
    await gate.waitForHeldServerMessage("fetch_agent_response");
    expect(gate.getHeldServerMessage("fetch_agent_response")?.payload).toMatchObject({
      agent: { id: session.agentId, pendingPermissions: [] },
    });
    await expect(deny).toBeDisabled();
    expect(gate.getClientRequestCount("fetch_agent_request")).toBeGreaterThan(reads);
    gate.releaseHeldServerMessage("fetch_agent_response");
    await expect(page.getByTestId("permission-request-question")).toHaveCount(0);
    expect(
      (await session.client.fetchAgent({ agentId: session.agentId }))?.agent.pendingPermissions,
    ).toEqual([]);
  } finally {
    await session.cleanup();
  }
});

test("a disconnected legacy approval requires a fresh status check before a deliberate new choice", async ({
  page,
}, testInfo) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "permission-legacy-drop-",
    title: "Legacy permission across disconnect",
    initialPrompt: "Emit a synthetic plan approval",
  });
  try {
    const gate = await installDaemonWebSocketGate(page, { stripPermissionResponseAttempts: true });
    await openAgentRoute(page, session);
    await waitForPermissionPrompt(page);
    gate.holdNextClientRequest(legacyRequest);
    await allowPermission(page);
    await gate.waitForHeldClientRequest();
    await gate.drop();
    gate.discardHeldClientRequest();
    await gate.waitForBlockedConnection();
    await expectReconnectingToastVisible(page);
    gate.restoreFresh();
    await expectReconnectingToastGone(page);
    await waitForPermissionPrompt(page);

    await expect(page.getByTestId("permission-response-error")).toHaveText(
      "Could not confirm your response.",
    );
    await expect(page.getByTestId("permission-request-deny").first()).toBeDisabled();
    await expect(page.getByTestId("permission-request-accept").first()).toBeDisabled();
    expect(gate.getClientRequests(legacyRequest)).toHaveLength(1);
    expect(gate.getClientRequests(attemptRequest)).toHaveLength(0);
    const checkStatus = page.getByRole("button", { name: "Check permission status" });
    const deny = page.getByTestId("permission-request-deny").first();
    gate.holdNextServerMessage("fetch_agent_response");
    await checkStatus.click();
    await gate.waitForHeldServerMessage("fetch_agent_response");
    expect(gate.getHeldServerMessage("fetch_agent_response")?.payload).toMatchObject({
      agent: {
        id: session.agentId,
        pendingPermissions: [
          expect.objectContaining({
            id: gate.getClientRequests(legacyRequest)[0]?.requestId,
          }),
        ],
      },
    });
    await expect(checkStatus).toBeDisabled();
    await expect(deny).toBeDisabled();
    expect(gate.getClientRequests(legacyRequest)).toHaveLength(1);

    gate.releaseHeldServerMessage("fetch_agent_response");
    await expect(deny).toBeEnabled();
    await expect(page.getByTestId("permission-response-error")).toHaveText(
      "Could not confirm your response.",
    );
    expect(gate.getClientRequests(legacyRequest)).toHaveLength(1);

    gate.holdNextServerMessage(legacyReceipt);
    await denyPermission(page);
    await gate.waitForHeldServerMessage(legacyReceipt);
    const receipt = gate.getHeldServerMessage(legacyReceipt)?.payload;
    expect(receipt).toMatchObject({ resolution: { behavior: "deny" } });
    gate.releaseHeldServerMessage(legacyReceipt);
    await expect(page.getByTestId("permission-request-question")).toHaveCount(0);
    const requests = gate.getClientRequests(legacyRequest);
    expect(requests).toMatchObject([
      { response: { behavior: "allow" } },
      { response: { behavior: "deny" } },
    ]);
    expect(
      (await session.client.fetchAgent({ agentId: session.agentId }))?.agent.pendingPermissions,
    ).toEqual([]);
    await testInfo.attach("legacy dropped and fresh choices", {
      body: JSON.stringify({ requests, receipt }),
      contentType: "application/json",
    });
  } finally {
    await session.cleanup();
  }
});
