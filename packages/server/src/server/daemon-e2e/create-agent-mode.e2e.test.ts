import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createDaemonTestContext } from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

test("an attended agent tool caller can discover and supply a cross-provider child mode", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "create-agent-mode-"));
  const ctx = await createDaemonTestContext({ paseoHomeRoot: root, agentToolsEnabled: true });
  try {
    const parent = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
      title: "Attended parent",
    });
    const toolsClient = ctx.daemon.nativeTools(parent.id);
    const { tools } = await toolsClient.listTools();
    const create = tools.find((tool) => tool.name === "create_agent");
    expect.soft(create?.description).toContain("settings.modeId");

    const args = {
      provider: "codex/gpt-5.4-mini",
      title: "Cross-provider child",
      initialPrompt: "Reply with OK",
    };
    const refused = await toolsClient.callTool({ name: "create_agent", arguments: args });
    expect(refused.isError).toBe(true);
    expect.soft(refused.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Pass an explicit mode in settings.modeId"),
      }),
    ]);
    expect((await ctx.client.fetchAgents({ subscribe: {} })).entries).toHaveLength(1);

    const inspected = await toolsClient.callTool({
      name: "inspect_provider",
      arguments: { provider: "codex" },
    });
    expect(inspected.isError).not.toBe(true);
    expect(inspected.structuredContent).toMatchObject({
      modes: expect.arrayContaining([expect.objectContaining({ id: "auto" })]),
    });
    const created = await toolsClient.callTool({
      name: "create_agent",
      arguments: { ...args, settings: { modeId: "auto" } },
    });
    expect(created.isError).not.toBe(true);
    expect(created.structuredContent).toMatchObject({ type: "codex", currentModeId: "auto" });
    const childId = (created.structuredContent as { agentId: string }).agentId;
    expect((await ctx.client.fetchAgent(childId))?.agent.currentModeId).toBe("auto");
    expect((await ctx.client.waitForFinish(childId, 5000)).status).toBe("idle");
  } finally {
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("strict launch settings reject a provider substitution before the first prompt", async () => {
  const onStartTurn = vi.fn();
  const agentClients = createTestAgentClients({ onStartTurn });
  const codex = agentClients.codex!;
  const open = codex.createSession.bind(codex);
  vi.spyOn(codex, "createSession").mockImplementation(async (...args) => {
    const session = await open(...args);
    const getInfo = session.getRuntimeInfo.bind(session);
    session.getRuntimeInfo = async () => ({ ...(await getInfo()), model: "substituted-model" });
    return session;
  });
  const daemon = await createTestPaseoDaemon({ agentClients });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await expect(
      client.createAgent({
        provider: "codex",
        cwd: daemon.paseoHome,
        model: "gpt-5.4-mini",
        verifyLaunchSettings: true,
        initialPrompt: "attempted task",
      }),
    ).rejects.toThrow(/model: requested gpt-5.4-mini, got substituted-model/);
    expect(onStartTurn).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await daemon.close();
  }
}, 20_000);
