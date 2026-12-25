import { beforeEach, describe, expect, it, vi } from "vitest";
import { runTailscaleSet } from "./tailscale.js";

const off = { ip: "100.64.0.9", address: null, state: "off" as const };
const setTailscaleEnabled = vi.fn();
const getDaemonStatus = vi.fn();
const close = vi.fn(async () => undefined);

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    getLastServerInfoMessage: () => ({ features: { tailscale: true } }),
    setTailscaleEnabled,
    getDaemonStatus,
    close,
  })),
}));

const options = { daemonTarget: { kind: "endpoint" as const, host: "100.64.0.9:6767" } };
const lost = Object.assign(new Error("socket closed"), { code: "DAEMON_CONNECTION_LOST" });

describe("daemon tailscale off", () => {
  beforeEach(() => {
    setTailscaleEnabled.mockReset();
    close.mockClear();
  });

  it("asks for --yes when the change would cut this connection", async () => {
    setTailscaleEnabled.mockResolvedValue({ confirmationRequired: true, tailscale: off });
    await expect(runTailscaleSet(false, options)).rejects.toMatchObject({
      code: "TAILSCALE_CONFIRMATION_REQUIRED",
    });
    expect(setTailscaleEnabled).toHaveBeenCalledWith(false, false);
    expect(close).toHaveBeenCalledOnce();
  });

  it("reports the expected disconnect once confirmed", async () => {
    getDaemonStatus.mockResolvedValue({
      tailscale: { ...off, state: "on", disconnectsCurrentConnection: true },
    });
    setTailscaleEnabled.mockRejectedValue(lost);
    const result = await runTailscaleSet(false, { ...options, yes: true });
    expect(setTailscaleEnabled).toHaveBeenCalledWith(false, true);
    expect(result.data).toMatchObject({ state: "disconnected" });
  });

  it("fails when a confirmed change loses a connection that did not use Tailscale", async () => {
    getDaemonStatus.mockResolvedValue({
      tailscale: { ...off, state: "on", disconnectsCurrentConnection: false },
    });
    setTailscaleEnabled.mockRejectedValue(lost);
    await expect(runTailscaleSet(false, { ...options, yes: true })).rejects.toBe(lost);
  });

  it("still fails when a connection drops without confirmation", async () => {
    setTailscaleEnabled.mockRejectedValue(lost);
    await expect(runTailscaleSet(false, options)).rejects.toBe(lost);
  });
});
