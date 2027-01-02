import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "../support/fixtures";
import { expectAgentIdle, expectAgentReadyToInterrupt } from "../support/helpers/agent-stream";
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

const request = "cancel_agent_request";
const response = "cancel_agent_response";
const prompt = "Hold a parity turn until steered or stopped.";

for (const scenario of ["delayed first request", "retry after a lost receipt"] as const) {
  test(`keeps composer Stop on its displayed turn through ${scenario}`, async ({
    page,
  }, testInfo) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-stop-turn-",
      title: "Composer Stop target",
      initialPrompt: prompt,
    });
    const client = session.client as unknown as DaemonClient;
    const { agentId } = session;
    const stop = page.getByRole("button", { name: "Stop agent", exact: true });
    const activeTurn = async () => (await client.fetchAgent({ agentId }))?.agent.activeTurn?.turnId;
    try {
      const gate = await installDaemonWebSocketGate(page);
      await openAgentRoute(page, session);
      await expectAgentReadyToInterrupt(page);
      await expect.poll(activeTurn).toBeTruthy();
      const intended = await activeTurn();
      gate.holdNextServerMessage(response);
      if (scenario === "delayed first request") {
        gate.holdNextClientRequest(request);
        await stop.click();
        await gate.waitForHeldClientRequest();
        await client.cancelAgent(agentId);
      } else {
        await stop.click();
        await gate.waitForHeldServerMessage(response);
        expect(gate.getHeldServerMessage(response)?.payload).toMatchObject({ cancelled: true });
        await gate.drop();
        await expect(page.getByText("Could not confirm the Stop outcome.")).toBeVisible();
        await gate.waitForBlockedConnection();
        await expectReconnectingToastVisible(page);
      }
      expect((await client.waitForFinish(agentId)).status).toBe("idle");
      await client.sendAgentMessage(agentId, prompt);
      await expect.poll(activeTurn).toBeTruthy();
      const next = await activeTurn();
      expect(next).not.toBe(intended);
      const original = gate.getClientRequests(request)[0];
      let declined: unknown;
      if (scenario === "delayed first request") {
        gate.releaseHeldClientRequest();
        await gate.waitForHeldServerMessage(response);
        const receipt = gate.getHeldServerMessage(response)?.payload;
        expect(receipt).toMatchObject({ requestId: original?.requestId });
        declined = (receipt as { cancelled?: boolean }).cancelled;
        gate.releaseHeldServerMessage(response);
      } else {
        gate.restoreFresh();
        await expectReconnectingToastGone(page);
        expect(gate.getClientRequests(request)).toHaveLength(1);
        // Explicitly reissue the captured browser intent on a different connection.
        expect(typeof original?.expectedTurnId).toBe("string");
        if (typeof original?.expectedTurnId !== "string")
          throw new Error("Stop must carry a turn ID");
        declined = await client.cancelAgent(agentId, { turnId: original.expectedTurnId });
      }
      const surviving = await activeTurn();
      await testInfo.attach("Stop attempt and authoritative turns", {
        body: JSON.stringify({ scenario, original, intended, next, declined, surviving }),
        contentType: "application/json",
      });
      expect(surviving).toBe(next);
      expect(declined).toBe(false);
      expect(original?.expectedTurnId).toBe(intended);
      expect(gate.getClientRequests(request)).toHaveLength(1);
      if (scenario === "delayed first request") {
        await expect(
          page.getByText("Stop declined. The intended turn may have changed."),
        ).toBeVisible();
      }

      // A fresh click on the new turn is a different intent and must still work.
      await expectAgentReadyToInterrupt(page);
      await stop.click();
      await expectAgentIdle(page);
      expect((await client.waitForFinish(agentId)).status).toBe("idle");
      const later = gate.getClientRequests(request)[1];
      expect(later?.expectedTurnId).toBe(next);
      expect(later?.requestId).not.toBe(original?.requestId);
    } finally {
      await session.cleanup();
    }
  });
}

test("keeps an ordinary composer Stop usable with a legacy peer", async ({ page }, testInfo) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "composer-legacy-stop-",
    title: "Legacy composer Stop",
    initialPrompt: prompt,
  });
  try {
    const gate = await installDaemonWebSocketGate(page, { stripTurnScopedStop: true });
    await openAgentRoute(page, session);
    await expectAgentReadyToInterrupt(page);
    gate.holdNextServerMessage(response);
    await page.getByRole("button", { name: "Stop agent", exact: true }).click();
    await gate.waitForHeldServerMessage(response);
    const requests = gate.getClientRequests(request);
    const receipt = gate.getHeldServerMessage(response)?.payload;
    await testInfo.attach("legacy Stop receipt", {
      body: JSON.stringify({ requests, receipt }),
      contentType: "application/json",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.expectedTurnId).toBeUndefined();
    expect(receipt).toMatchObject({ cancelled: true, requestId: requests[0]?.requestId });
    gate.releaseHeldServerMessage(response);
    await expectAgentIdle(page);
    expect((await session.client.waitForFinish(session.agentId)).status).toBe("idle");
  } finally {
    await session.cleanup();
  }
});
