import { beforeEach, describe, expect, it, vi } from "vitest";
import { remoteConfigEdit } from "./config.js";

const features: Record<string, boolean> = {};
const patchDaemonConfig = vi.fn();
const editDaemonConfig = vi.fn();

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    getLastServerInfoMessage: () => ({ features }),
    patchDaemonConfig,
    editDaemonConfig,
    close: async () => undefined,
  })),
}));

const options = { daemonTarget: { kind: "endpoint" as const, host: "devbox:6767" } };

describe("daemon config on a remote host", () => {
  beforeEach(() => {
    Object.assign(features, {
      daemonConfigEdit: true,
      daemonToolsConfig: true,
      relayKeepAwake: true,
    });
    patchDaemonConfig.mockReset();
    editDaemonConfig.mockReset();
  });

  it("changes relay keep-awake and reports the host's value", async () => {
    patchDaemonConfig.mockResolvedValue({ config: { relay: { enabled: true, keepAwake: true } } });
    const result = await remoteConfigEdit("relay.keepAwake", { value: true }, options);
    expect(patchDaemonConfig).toHaveBeenCalledWith({ relay: { keepAwake: true } });
    expect(result.data).toMatchObject({ action: "set", saved: true, value: true });
  });

  it("refuses keep-awake on a host that cannot hold it", async () => {
    features.relayKeepAwake = false;
    await expect(remoteConfigEdit("relay.keepAwake", { value: true }, options)).rejects.toThrow(
      "only macOS hosts",
    );
    expect(patchDaemonConfig).not.toHaveBeenCalled();
  });

  it("edits only the browser alias on a host that ignores tool groups", async () => {
    features.daemonToolsConfig = false;
    for (const path of ["tools.enabled", "tools.groups.browser"])
      await expect(remoteConfigEdit(path, { value: false }, options)).rejects.toThrow(
        "Update the host",
      );
    expect(patchDaemonConfig).not.toHaveBeenCalled();
    patchDaemonConfig.mockResolvedValue({ config: { browserTools: { enabled: false } } });
    await remoteConfigEdit("browserTools.enabled", { value: false }, options);
    expect(patchDaemonConfig).toHaveBeenCalledWith({ browserTools: { enabled: false } });
  });

  it.each([
    ["relay.keepAwake", { relay: { keepAwake: false } }],
    ["tools.enabled", { tools: { enabled: true } }],
    ["tools.groups.changeRequests", { tools: { groups: { changeRequests: true } } }],
    ["browserTools.enabled", { browserTools: { enabled: false } }],
  ])("restores the default when unsetting %s", async (path, patch) => {
    patchDaemonConfig.mockResolvedValue({ config: {} });
    await remoteConfigEdit(path, { unset: true }, options);
    expect(patchDaemonConfig).toHaveBeenCalledWith(patch);
  });

  it("rejects other relay and tool paths, naming the ones it can edit", async () => {
    for (const path of ["tools", "tools.groups.unknown", "relay.enabled", "browserTools"])
      await expect(remoteConfigEdit(path, { value: true }, options)).rejects.toThrow(
        `Cannot edit ${path} on a remote host. Edit one of: `,
      );
    await expect(
      remoteConfigEdit("tools.groups.schedules", { value: "no" }, options),
    ).rejects.toThrow("must be true or false");
    expect(patchDaemonConfig).not.toHaveBeenCalled();
    expect(editDaemonConfig).not.toHaveBeenCalled();
  });
});
