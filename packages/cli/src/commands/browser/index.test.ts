import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { BrowserCommandExecuteResponseSchema } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import {
  AgentSnapshotPayloadSchema,
  ServerInfoStatusPayloadSchema,
} from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { createCli } from "../../cli.js";

vi.mock("../../utils/client.js", () => ({ connectToDaemon: vi.fn() }));

const testAgent = AgentSnapshotPayloadSchema.parse({
  id: "agent-1",
  provider: "claude",
  cwd: "/workspace",
  model: null,
  createdAt: "2026-10-10T00:00:00.000Z",
  updatedAt: "2026-10-10T00:00:00.000Z",
  lastUserMessageAt: null,
  status: "idle",
  capabilities: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: false,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  },
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  persistence: null,
  title: "Caller",
  labels: {},
});

describe("registered browser CLI commands", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([undefined, "b".repeat(64)])(
    "sends new-tab without a URL for browser host %s",
    async (browserHostId) => {
      const client = new DaemonClient({
        url: "ws://daemon.test",
        clientId: "browser-new-tab-test",
        reconnect: { enabled: false },
      });
      vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue(
        ServerInfoStatusPayloadSchema.parse({
          status: "server_info",
          serverId: "server-test",
          features: { browserCommandCli: true },
        }),
      );
      const executeBrowserCommand = vi.spyOn(client, "executeBrowserCommand").mockResolvedValue(
        BrowserCommandExecuteResponseSchema.parse({
          type: "browser.command.execute.response",
          payload: {
            requestId: "browser-new-tab",
            result: {
              requestId: "browser-new-tab",
              ok: true,
              result: {
                command: "new_tab",
                browserId: "11111111-1111-4111-8111-111111111111",
                workspaceId: "workspace-1",
                url: "about:blank",
              },
            },
            context: { agentId: "agent-1", workspaceId: "workspace-1" },
          },
        }).payload,
      );
      const fetchAgent = vi.spyOn(client, "fetchAgent").mockImplementation(async (input) => {
        const agentId = typeof input === "string" ? input : input.agentId;
        return agentId === "agent-1" ? { agent: testAgent, project: null } : null;
      });
      vi.spyOn(client, "close").mockResolvedValue();
      vi.mocked(connectToDaemon).mockResolvedValueOnce(client);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

      await (
        await createCli()
      ).parseAsync([
        "node",
        "paseo",
        "browser",
        "new-tab",
        ...(browserHostId ? ["--browser-host", browserHostId] : []),
        "--agent",
        "agent-1",
        "--workspace",
        "workspace-1",
        "--json",
        "--host",
        "daemon.test:12345",
      ]);

      expect(fetchAgent).toHaveBeenCalledWith({ agentId: "agent-1" });
      expect(executeBrowserCommand).toHaveBeenCalledWith(
        {
          command: { command: "new_tab", args: {} },
          agentId: "agent-1",
          workspaceId: "workspace-1",
          ...(browserHostId ? { browserHostId } : {}),
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(stdout).toHaveBeenCalled();
    },
  );
  it.each([
    {
      name: "old daemon without workspace-bound send",
      recipientWorkspace: "workspace-1",
      responseWorkspace: "workspace-1",
      captures: false,
      sends: false,
      unsupported: true,
      error: "Update the daemon before sending browser feedback",
    },
    {
      name: "matching workspace",
      recipientWorkspace: "workspace-1",
      responseWorkspace: "workspace-1",
      captures: true,
      sends: true,
    },
    {
      name: "missing response scope",
      recipientWorkspace: "workspace-1",
      responseWorkspace: undefined,
      captures: true,
      sends: false,
    },
    {
      name: "chat outside a workspace",
      recipientWorkspace: undefined,
      responseWorkspace: "workspace-1",
      captures: false,
      sends: false,
    },
    {
      name: "archived chat",
      recipientWorkspace: "workspace-1",
      responseWorkspace: "workspace-1",
      captures: false,
      sends: false,
      archived: true,
      error: "active chat",
    },
    {
      name: "a different canonical ID after capture",
      recipientWorkspace: "workspace-1",
      responseWorkspace: "workspace-1",
      captures: true,
      sends: false,
      changedId: true,
      error: "target chat changed",
    },
    {
      name: "chat moved during capture",
      recipientWorkspace: "workspace-2",
      responseWorkspace: "workspace-1",
      captures: true,
      sends: false,
      moved: true,
    },
  ])("protects a screenshot recipient in $name", async (scenario) => {
    const client = new DaemonClient({
      url: "ws://daemon.test",
      clientId: "browser-feedback-test",
      reconnect: { enabled: false },
    });
    const browserId = "11111111-1111-4111-8111-111111111111";
    vi.spyOn(client, "getLastServerInfoMessage").mockReturnValue(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "server-test",
        features: {
          browserCommandCli: true,
          ...(!scenario.unsupported ? { workspaceBoundAgentMessages: true } : {}),
        },
      }),
    );
    const lookup = vi
      .spyOn(client, "fetchAgent")
      .mockResolvedValueOnce({
        agent: {
          ...testAgent,
          workspaceId: scenario.moved ? "workspace-1" : scenario.recipientWorkspace,
          ...(scenario.archived ? { archivedAt: "2026-12-17T14:00:00.000Z" } : {}),
        },
        project: null,
      })
      .mockResolvedValue({
        agent: {
          ...testAgent,
          id: scenario.changedId ? "agent-2" : testAgent.id,
          workspaceId: scenario.recipientWorkspace,
        },
        project: null,
      });
    const capture = vi.spyOn(client, "executeBrowserCommand").mockResolvedValue(
      BrowserCommandExecuteResponseSchema.parse({
        type: "browser.command.execute.response",
        payload: {
          requestId: "browser-screenshot",
          result: {
            requestId: "browser-screenshot",
            ok: true,
            result: {
              command: "screenshot",
              browserId,
              mimeType: "image/png",
              dataBase64: "dGVzdA==",
              width: 375,
              height: 667,
            },
          },
          context: { agentId: "agent-1", workspaceId: scenario.responseWorkspace },
        },
      }).payload,
    );
    const send = vi.spyOn(client, "sendAgentMessage").mockResolvedValue({ agentId: "agent-1" });
    vi.spyOn(client, "close").mockResolvedValue();
    vi.mocked(connectToDaemon).mockResolvedValueOnce(client);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI failed");
    });
    const cli = await createCli();
    const result = cli.parseAsync([
      "node",
      "paseo",
      "browser",
      "screenshot",
      browserId,
      "--attach-to",
      "Caller",
      "--workspace",
      "workspace-1",
      "--json",
      "--host",
      "daemon.test:12345",
    ]);
    if (!scenario.sends) {
      await expect(result).rejects.toThrow("CLI failed");
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(scenario.error ?? "same workspace"),
      );
      if (scenario.unsupported) expect(lookup).not.toHaveBeenCalled();
      else expect(lookup).toHaveBeenNthCalledWith(1, { agentId: "Caller" });
      if (scenario.moved || scenario.changedId) {
        expect(lookup).toHaveBeenNthCalledWith(2, { agentId: "agent-1" });
      }
      expect(send).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledTimes(scenario.captures ? 1 : 0);
      return;
    }
    await result;
    expect(lookup).toHaveBeenNthCalledWith(1, { agentId: "Caller" });
    expect(lookup).toHaveBeenNthCalledWith(2, { agentId: "agent-1" });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "agent-1", workspaceId: "workspace-1" }),
      expect.anything(),
    );
    expect(send).toHaveBeenCalledWith(
      "agent-1",
      "",
      expect.objectContaining({
        expectedWorkspaceId: "workspace-1",
        images: [{ data: "dGVzdA==", mimeType: "image/png" }],
      }),
    );
    const output = stdout.mock.calls.map(([value]) => String(value)).join("");
    expect(JSON.parse(output).result).toMatchObject({
      agentId: "agent-1",
      browserId,
      width: 375,
      height: 667,
    });
    expect(output).not.toContain("dGVzdA==");
  });
});
