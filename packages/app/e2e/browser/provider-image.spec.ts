import { createHash, randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "../support/fixtures";
import { createSettledMockAgent } from "../support/helpers/assistant-images";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { wsRoutePatternForPort } from "../support/helpers/daemon-port";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { addScheduleHostAndReload } from "../support/helpers/schedule-host";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";

const fixtureAlt = "Protected fixture image";

async function renderedImage(locator: Locator) {
  await expect(locator).toBeVisible();
  await expect
    .poll(() =>
      locator.evaluate((element) => {
        const image = element instanceof HTMLImageElement ? element : element.querySelector("img");
        return image?.complete ? [image.naturalWidth, image.naturalHeight] : null;
      }),
    )
    .toEqual([1, 1]);
  return locator.evaluate(async (element) => {
    const image = element instanceof HTMLImageElement ? element : element.querySelector("img");
    if (!image) throw new Error("Missing rendered image element");
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const canvasContext = canvas.getContext("2d");
    if (!canvasContext) throw new Error("Missing canvas context");
    canvasContext.drawImage(image, 0, 0);
    const pixels = [...canvasContext.getImageData(0, 0, 1, 1).data];
    const response = await fetch(image.currentSrc);
    const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
    const sha256 = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return { pixels, sha256 };
  });
}

async function observeProtectedReads(page: Page, port: number, deniedAgentId: string) {
  let deny = false;
  const reads: { agentId?: string; imageId?: string }[] = [];
  const unscopedReads: string[] = [];
  await page.routeWebSocket(wsRoutePatternForPort(String(port)), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      const envelope = parseWsJsonFrame<{
        type: string;
        message?: { type: string; mode?: string; agentId?: string; imageId?: string };
      }>(frame);
      const message = envelope?.message;
      if (message?.type === "file_explorer_request" && message.mode === "file") {
        unscopedReads.push(message.type);
      }
      if (message?.type === "agent.image.read.request") {
        const { agentId, imageId } = message;
        reads.push({ agentId, imageId });
        if (deny) {
          server.send(
            JSON.stringify({ ...envelope, message: { ...message, agentId: deniedAgentId } }),
          );
          return;
        }
      }
      server.send(frame);
    });
  });
  return {
    reads,
    unscopedReads,
    deny: () => {
      deny = true;
    },
  };
}

test("protected provider images render with scoped bytes before and after restart and fail closed", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const daemon = await startIsolatedHostDaemon(randomUUID());
  let workspace: Awaited<ReturnType<typeof seedWorkspace>> | undefined;
  let reader: DaemonClient | undefined;
  try {
    workspace = await seedWorkspace({ repoPrefix: "provider-image-", port: daemon.port });
    reader = await connectDaemonClient<DaemonClient>({
      port: daemon.port,
      clientIdPrefix: "provider-image-proof",
    });
    const agent = await createSettledMockAgent(workspace, "Protected image");
    const unrelatedAgent = await createSettledMockAgent(workspace, "Unrelated chat");
    const observed = await observeProtectedReads(page, daemon.port, unrelatedAgent.id);
    await page.goto("/");
    await addScheduleHostAndReload({
      page,
      serverId: daemon.serverId,
      label: "Image fixture",
      port: daemon.port,
    });
    const route = buildAgentRoute(agent.workspaceId, agent.id, daemon.serverId);
    await page.goto(route);
    await expect(page.getByText(agent.title, { exact: true }).first()).toBeVisible();

    await workspace.client.sendAgentMessage(agent.id, "Emit protected provider image fixture");
    expect((await workspace.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
    const timeline = await reader.fetchAgentTimeline(agent.id, {
      direction: "tail",
      projection: "projected",
    });
    const imageRow = timeline.entries.find(
      ({ item }) => item.type === "assistant_message" && item.providerImages?.length,
    )?.item;
    if (imageRow?.type !== "assistant_message") throw new Error("Missing protected fixture row");
    const reference = imageRow.providerImages?.[0];
    expect(reference?.altText).toBe(fixtureAlt);
    if (!reference) throw new Error("Fixture did not emit a typed image reference");
    // The old text-only field offers an upgrade notice without disclosing a path.
    expect(imageRow.text).toContain("Image output. Update Paseo to view this attachment.");
    expect(imageRow.text).not.toContain("](");
    await expect(reader.readAgentImage(unrelatedAgent.id, reference.id)).rejects.toThrow();
    const bytes = await reader.readAgentImage(agent.id, reference.id);
    const expectedHash = createHash("sha256").update(bytes.bytes).digest("hex");

    const preview = page.getByRole("button", { name: fixtureAlt, exact: true });
    const first = await renderedImage(preview);
    expect(first.sha256).toBe(expectedHash);
    expect(first.pixels[3]).toBeGreaterThan(0);
    expect(observed.reads).toContainEqual({ agentId: agent.id, imageId: reference.id });
    await expect(page.getByText("Image output. Update Paseo to view this attachment.")).toHaveCount(
      0,
    );
    await preview.click();
    const lightbox = page.getByTestId("attachment-lightbox-image");
    expect(await renderedImage(lightbox)).toEqual(first);
    await page.screenshot({ path: testInfo.outputPath("protected-image-lightbox.png") });
    await page.keyboard.press("Escape");
    await expect(lightbox).toHaveCount(0);

    const readsBeforeRestart = observed.reads.length;
    await daemon.restart();
    await page.goto(route);
    expect(await renderedImage(preview)).toEqual(first);
    expect(observed.reads.slice(readsBeforeRestart)).toContainEqual({
      agentId: agent.id,
      imageId: reference.id,
    });
    await page.screenshot({ path: testInfo.outputPath("protected-image-restarted.png") });

    observed.deny();
    const readsBeforeDenial = observed.reads.length;
    await page.reload();
    await expect(page.getByText("Image unavailable", { exact: true })).toBeVisible();
    await expect(preview).toHaveCount(0);
    expect(observed.reads.slice(readsBeforeDenial)).toContainEqual({
      agentId: agent.id,
      imageId: reference.id,
    });
    expect(observed.unscopedReads).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("protected-image-denied.png") });
    await testInfo.attach("protected-image-byte-and-pixel-proof", {
      body: JSON.stringify(first),
      contentType: "application/json",
    });
  } finally {
    await reader?.close().catch(() => undefined);
    try {
      await workspace?.cleanup();
    } finally {
      await daemon.close();
    }
  }
});
