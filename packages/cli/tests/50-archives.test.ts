import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import { createTempDirs, startTestDaemon, type TestDaemonContext } from "./helpers/test-daemon.ts";
import { AGENT_PROVIDER_DEFINITIONS } from "@getpaseo/protocol/provider-manifest";
import { getAvailablePort } from "./helpers/network.ts";
import { WebSocketServer } from "ws";

const builtCli = fileURLToPath(new URL("../bin/paseo", import.meta.url));
const exec = promisify(execFile);
const offlineEnv = {
  PATH: process.env.PATH,
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
};
const providers = Object.fromEntries(
  AGENT_PROVIDER_DEFINITIONS.map(({ id }) => [id, { enabled: false }]),
);

async function startArchiveDaemon() {
  const dirs = await createTempDirs();
  await writeFile(
    join(dirs.paseoHome, "config.json"),
    JSON.stringify({
      version: 1,
      agents: { providers },
    }),
  );
  return startTestDaemon({
    ...dirs,
    baseEnv: offlineEnv,
    env: { PASEO_NODE_ENV: "development", NODE_ENV: "development" },
  });
}

function cli(ctx: TestDaemonContext, ...args: string[]) {
  return invokeCli(ctx, args);
}

function invokeCli(
  ctx: TestDaemonContext,
  args: string[],
  password?: string,
  home = ctx.paseoHome,
) {
  return exec(process.execPath, [builtCli, ...args, "--json"], {
    cwd: ctx.workDir,
    env: {
      ...offlineEnv,
      HOME: home,
      USERPROFILE: home,
      PASEO_HOME: home,
      PASEO_PASSWORD: password,
    },
    timeout: 45_000,
  });
}

async function json(ctx: TestDaemonContext, ...args: string[]) {
  const { stdout } = await cli(ctx, ...args);
  return JSON.parse(stdout);
}

function endpoint(ctx: TestDaemonContext) {
  return `127.0.0.1:${ctx.port}`;
}

async function verifyArchiveHostCredentials(ctx: TestDaemonContext) {
  const primarySecret = "synthetic-primary-password";
  const secondarySecret = "synthetic-secondary-password";
  const privatePath = "synthetic-private-endpoint-path";
  const localToken = "synthetic_local_credential".padEnd(43, "_");
  const auth = new Map<string, { authorization?: string; hello: unknown }>();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const pinnedEndpoint = `127.0.0.1:${address.port}`;
  const origin = `ws://${pinnedEndpoint}`;
  server.on("connection", (socket, request) => {
    const path = new URL(request.url ?? "/", origin).pathname;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "hello") {
        auth.set(path, { authorization: request.headers.authorization, hello: frame.auth });
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: `srv_${path.slice(1)}`,
                hostname: null,
                version: null,
                features: { workspaceArchiveList: true, archiveHeads: true },
              },
            },
          }),
        );
      }
      if (frame.type !== "session" || frame.message.type !== "workspace.archive.list.request")
        return;
      const requestId = frame.message.requestId;
      socket.send(
        JSON.stringify({
          type: "session",
          message:
            path === `/${privatePath}`
              ? {
                  type: "rpc_error",
                  payload: {
                    requestId,
                    requestType: frame.message.type,
                    error: `Synthetic error reflecting ${primarySecret} and ${secondarySecret}`,
                    code: "access_denied",
                  },
                }
              : {
                  type: "workspace.archive.list.response",
                  payload: { requestId, workspaces: [], hasMore: false },
                },
        }),
      );
    });
  });
  const targets = [
    "workspace",
    "archives",
    "--host",
    `${origin}/primary`,
    "--also-host",
    `${origin}/anonymous`,
    "--also-host",
    `${origin}/explicit?password=${secondarySecret}`,
  ];
  try {
    const home = join(ctx.paseoHome, "archive-credential-fixture");
    await mkdir(home);
    await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: pinnedEndpoint }));
    await writeFile(join(home, "local-credential"), localToken, { mode: 0o600 });
    const result = await invokeCli(
      ctx,
      [...targets, "--also-host", pinnedEndpoint],
      primarySecret,
      home,
    );
    assert.equal(JSON.parse(result.stdout).hosts.length, 4);
    assert.deepEqual(auth.get("/primary"), {
      authorization: `Bearer ${primarySecret}`,
      hello: { kind: "password", password: primarySecret },
    });
    assert.deepEqual(auth.get("/anonymous"), { authorization: undefined, hello: undefined });
    assert.deepEqual(auth.get("/explicit"), {
      authorization: `Bearer ${secondarySecret}`,
      hello: { kind: "password", password: secondarySecret },
    });
    assert.deepEqual(auth.get("/ws"), {
      authorization: undefined,
      hello: { kind: "localCredential", token: localToken },
    });
    const assertPrivate = (output: string) => {
      for (const secret of [primarySecret, secondarySecret, privatePath, localToken]) {
        assert(!output.includes(secret), "Archive command disclosed a synthetic credential");
      }
    };
    assertPrivate(result.stdout + result.stderr);
    await assert.rejects(
      invokeCli(ctx, [...targets, "--also-host", `${origin}/${privatePath}`], primarySecret, home),
      (error: { stderr: string; stdout: string }) => {
        assertPrivate(error.stdout + error.stderr);
        assert.match(error.stderr, /ARCHIVE_HOST_FAILED/);
        assert.equal(error.stdout, "");
        return true;
      },
    );
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const first = await startArchiveDaemon();
try {
  await verifyArchiveHostCredentials(first);
  const second = await startArchiveDaemon();
  try {
    const admin = createHostClient(endpoint(first), {
      clientId: "cid_archives_admin",
      reconnect: { enabled: false },
    });
    const reader = createHostClient(endpoint(first), {
      clientId: "cid_archives_reader",
      sessionPermissions: ["daemon.read", "workspace.read"],
      reconnect: { enabled: false },
    });
    try {
      await admin.connect();
      await reader.connect();

      const emptyIds = [];
      for (const name of ["Archive fixture alpha", "Archive fixture beta"]) {
        const cwd = join(first.workDir, name);
        await mkdir(cwd);
        const { workspace } = await admin.createWorkspace({
          source: { kind: "directory", path: cwd },
          title: name,
        });
        assert(workspace);
        emptyIds.push(workspace.id);
        const archived = await admin.archiveWorkspace(workspace.id);
        assert(archived.archivedAt);
      }

      const { hosts } = await json(
        first,
        "workspace",
        "archives",
        "--home",
        first.paseoHome,
        "--also-host",
        endpoint(second),
        "--query",
        "Archive fixture",
        "--limit",
        "1",
      );
      assert.equal(hosts.length, 2);
      assert.equal(hosts[0].serverId, admin.getLastServerInfoMessage()?.serverId);
      assert.equal(hosts[0].workspaces.length, 1);
      assert.deepEqual(hosts[0].workspaces[0].agents, []);
      assert(hosts[0].hasMore && hosts[0].nextCursor);
      assert.deepEqual(hosts[1].workspaces, []);
      assert.equal(hosts[1].nextCursor, null);

      const continueArgs = [
        "workspace",
        "archives",
        "--query",
        "Archive fixture",
        "--limit",
        "1",
        "--cursor",
        hosts[0].nextCursor,
      ];
      const { hosts: next } = await json(first, ...continueArgs);
      assert.equal(next[0].nextCursor, null);
      assert.deepEqual(
        new Set([hosts[0].workspaces[0].workspaceId, next[0].workspaces[0].workspaceId]),
        new Set(emptyIds),
      );
      await assert.rejects(cli(second, ...continueArgs), /host that returned this cursor/);
      await assert.rejects(
        cli(
          first,
          "workspace",
          "archives",
          "--home",
          first.paseoHome,
          "--also-host",
          `127.0.0.1:${await getAvailablePort()}`,
        ),
        /ARCHIVE_HOST_FAILED/,
      );
      assert.equal((await reader.listArchivedWorkspaces({ limit: 10 })).workspaces.length, 2);
      await assert.rejects(reader.undoWorkspaceArchive(emptyIds[0]), { code: "access_denied" });
      await assert.rejects(reader.clearWorkspaceAttention(emptyIds[0]), { code: "access_denied" });
      await assert.rejects(reader.markWorkspaceUnread(emptyIds[0]), { code: "access_denied" });
      await assert.rejects(reader.refreshAgent("unavailable", undefined, { archivedOnly: true }), {
        code: "access_denied",
      });

      assert.deepEqual(await json(first, "workspace", "undo-archive", emptyIds[0]), {
        workspaceId: emptyIds[0],
        status: "restored",
      });
      assert((await admin.fetchWorkspaces()).entries.some((entry) => entry.id === emptyIds[0]));

      const workspaceId = emptyIds[0];
      const cwd = join(first.workDir, "Archive fixture alpha");
      const archivedAgent = await admin.createAgent({
        provider: "mock",
        model: "e2e-fast-stream",
        modeId: "load-test",
        cwd,
        workspaceId,
        title: "Mock archived agent",
      });
      const retainedAgent = await admin.createAgent({
        provider: "mock",
        model: "e2e-fast-stream",
        modeId: "load-test",
        cwd,
        workspaceId,
        title: "Mock retained agent",
      });

      assert.deepEqual(await json(first, "workspace", "mark-unread", workspaceId), {
        workspaceId,
        read: false,
      });
      const attention = async () =>
        (await admin.fetchAgentHistory({ filter: { workspaceId } })).entries
          .map(({ agent }) => agent.requiresAttention)
          .filter(Boolean).length;
      assert.equal(await attention(), 1);
      assert.deepEqual(await json(first, "workspace", "mark-read", workspaceId), {
        workspaceId,
        read: true,
      });
      assert.equal(await attention(), 0);
      await assert.rejects(
        cli(first, "workspace", "mark-read", emptyIds[1]),
        /Workspace not found/,
      );

      await admin.archiveAgent(archivedAgent.id);
      const findArchived = () =>
        json(first, "agent", "archives", "--workspace", workspaceId, "--query", "Mock archived");
      const archivedPage = await findArchived();
      assert.deepEqual(
        archivedPage.agents.map((agent: { agentId: string }) => agent.agentId),
        [archivedAgent.id],
      );
      const restores = await Promise.allSettled([
        json(first, "agent", "unarchive", archivedAgent.id),
        json(first, "agent", "unarchive", archivedAgent.id),
      ]);
      const accepted = restores.filter((result) => result.status === "fulfilled");
      assert.equal(accepted.length, 1, JSON.stringify(restores));
      assert.equal(accepted[0].value.status, "unarchived");
      assert.deepEqual((await findArchived()).agents, []);
      await assert.rejects(
        cli(first, "agent", "unarchive", retainedAgent.id),
        /no longer archived/,
      );

      const archivedOwner = await admin.archiveWorkspace(workspaceId);
      assert(archivedOwner.archivedAt);
      await assert.rejects(
        cli(first, "agent", "unarchive", archivedAgent.id),
        /archived workspace|workspace.*archived|ARCHIVED_WORKSPACE/i,
      );
      assert(
        (await admin.listArchivedWorkspaces({ limit: 10 })).workspaces.some(
          (row) => row.workspaceId === workspaceId,
        ),
      );
    } finally {
      await reader.close();
      await admin.close();
    }
  } finally {
    await second.stop();
  }
} finally {
  await first.stop();
}

console.log("Built CLI archive commands passed against two isolated daemons.");
