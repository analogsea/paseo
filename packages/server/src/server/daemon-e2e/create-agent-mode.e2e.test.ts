import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createDaemonTestContext } from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { BuiltinPluginLoader } from "../plugins/builtin/index.js";

test("an attended agent tool caller can discover and supply a cross-provider child mode", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "create-agent-mode-"));
  const ctx = await createDaemonTestContext({ paseoHomeRoot: root, agentToolsEnabled: true });
  try {
    const parent = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "auto",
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

// Advertises the modes `agy acp` does, none of which carries Paseo metadata over ACP.
const FAKE_AGY = `
const { createInterface } = require("node:readline");
if (process.argv.includes("--version")) {
  console.log("1.5.25");
  process.exit(0);
}
let mode = "default";
const select = (id, currentValue, values) => ({
  id, name: id, category: id, type: "select", currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = () => [
  select("model", "gemini", ["gemini"]),
  select("mode", mode, ["default", "accept-edits", "auto", "plan"]),
];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === "session/new") {
    mode = "default";
    send({ id, result: { sessionId: "native", configOptions: configOptions() } });
    send({ method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "available_commands_update", availableCommands: [] } } });
  } else if (method === "session/load") {
    send({ id, result: { configOptions: configOptions() } });
  } else if (method === "session/set_config_option") {
    if (params.configId === "mode") mode = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else if (id !== undefined) send({ id, result: { stopReason: "end_turn" } });
});
`;

type Client = ReturnType<Awaited<ReturnType<typeof createTestPaseoDaemon>>["nativeTools"]>;

async function callTool(mcp: Client, name: string, args: Record<string, unknown>) {
  const result = await mcp.callTool({ name, arguments: args });
  return result.isError ? { error: result.content } : result.structuredContent;
}

test("a constrained caller creates Antigravity agents in any mode the harness allows", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "antigravity-create-mode-"));
  const agy = path.join(root, "agy.cjs");
  await writeFile(agy, FAKE_AGY);
  const ctx = await createDaemonTestContext({
    paseoHomeRoot: root,
    agentToolsEnabled: true,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
    providerOverrides: { antigravity: { command: [process.execPath, agy, "acp"] } },
  });
  let mcp: Client | undefined;

  try {
    const caller = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
      title: "Plan caller",
    });
    // The fake client rejects Claude's mode ids at creation but accepts them as a mode change.
    await ctx.client.setAgentMode(caller.id, "plan");
    mcp = ctx.daemon.nativeTools(caller.id);

    // Nothing has loaded the Antigravity catalog for this directory when the caller asks.
    // A legacy relative child directory resolves against the caller's cwd before cold discovery.
    const childSubdir = path.join(root, "relative-child-dir");
    await mkdir(childSubdir, { recursive: true });
    const created = await callTool(mcp, "create_agent", {
      provider: "antigravity/gemini",
      title: "Auto child",
      initialPrompt: "Reply with OK",
      settings: { modeId: "auto" },
      relationship: { kind: "subagent" },
      workspace: { kind: "current", cwd: "relative-child-dir" },
    });
    expect(created).toEqual(
      expect.objectContaining({ type: "antigravity", currentModeId: "auto", cwd: childSubdir }),
    );

    // The daemon keeps permission tiers to itself, so read them there and not from the client.
    // agy's plan mode can still edit and run commands once approved, so it ranks with default.
    const { agentId } = created as { agentId: string };
    const availableModes = ctx.daemon.daemon.agentManager.getAgent(agentId)?.availableModes;
    expect(availableModes).toEqual([
      expect.objectContaining({ id: "default", permissionTier: "safe", icon: "Shield" }),
      expect.objectContaining({
        id: "accept-edits",
        permissionTier: "moderate",
        icon: "ShieldPlus",
      }),
      expect.objectContaining({
        id: "auto",
        permissionTier: "dangerous",
        isUnattended: false,
        icon: "ShieldAlert",
      }),
      expect.objectContaining({ id: "plan", permissionTier: "safe", icon: "ShieldEllipsis" }),
      expect.objectContaining({
        id: "full-access",
        permissionTier: "dangerous",
        colorTier: "dangerous",
        isUnattended: true,
        icon: "ShieldOff",
      }),
    ]);
    expect(availableModes?.find((mode) => mode.id === "auto")?.colorTier).toBeUndefined();
    // Clients get the same modes without the tiers.
    expect((await ctx.client.fetchAgent(agentId))?.agent.availableModes).toEqual(
      availableModes?.map(({ permissionTier: _tier, ...mode }) => mode),
    );
  } finally {
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("a resumed Antigravity agent cannot raise its own mode after a daemon restart", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "antigravity-restart-self-mode-"));
  const agy = path.join(root, "agy.cjs");
  await writeFile(agy, FAKE_AGY);
  const startDaemon = () =>
    createDaemonTestContext({
      paseoHomeRoot: root,
      cleanup: false,
      agentToolsEnabled: true,
      builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
      providerOverrides: { antigravity: { command: [process.execPath, agy, "acp"] } },
    });

  let ctx1: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let ctx2: Awaited<ReturnType<typeof startDaemon>> | undefined;

  try {
    ctx1 = await startDaemon();
    const caller = await ctx1.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
      title: "Parent",
    });
    await ctx1.client.setAgentMode(caller.id, "acceptEdits");
    const mcp1 = ctx1.daemon.nativeTools(caller.id);
    const created = await callTool(mcp1, "create_agent", {
      provider: "antigravity/gemini",
      title: "Persisted Antigravity child",
      initialPrompt: "Reply with OK",
      settings: { modeId: "accept-edits" },
    });
    const childId = (created as { agentId: string }).agentId;
    expect((await ctx1.client.waitForFinish(childId, 5000)).status).toBe("idle");
    await ctx1.cleanup();
    ctx1 = undefined;

    // Restart against the same home: the child resumes from storage with a cold catalog.
    ctx2 = await startDaemon();
    await ctx2.client.sendMessage(childId, "Reply with OK");
    expect((await ctx2.client.waitForFinish(childId, 5000)).status).toBe("idle");
    const childMcp = ctx2.daemon.nativeTools(childId);

    expect(
      await callTool(childMcp, "set_agent_mode", { agentId: childId, modeId: "auto" }),
    ).toEqual({
      error: [
        expect.objectContaining({
          text: expect.stringContaining("cannot set more permissive mode 'auto' (antigravity)"),
        }),
      ],
    });
    expect(
      await callTool(childMcp, "send_agent_prompt", {
        agentId: childId,
        prompt: "Go",
        sessionMode: "full-access",
      }),
    ).toEqual({
      error: [
        expect.objectContaining({ text: expect.stringContaining("cannot set unattended mode") }),
      ],
    });
    expect(
      await callTool(childMcp, "set_agent_mode", { agentId: childId, modeId: "plan" }),
    ).toEqual({ success: true, newMode: "plan" });

    // The parent's harness decides what it does to another agent's mode.
    const parentMcp = ctx2.daemon.nativeTools(caller.id);
    expect(
      await callTool(parentMcp, "set_agent_mode", { agentId: childId, modeId: "auto" }),
    ).toEqual({ success: true, newMode: "auto" });
    expect((await ctx2.client.fetchAgent(childId))?.agent.currentModeId).toBe("auto");
  } finally {
    await ctx1?.cleanup();
    await ctx2?.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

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
