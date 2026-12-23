import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { selectP5Turn } from "./interactions.mjs";

export const sdkVersion = "1.6.1";
export const model = "paseo-loopback";
export const apiKey = "cursor-fixture-key";
export const assistantText = "PASEO_FIXTURE_DONE";
export const callId = "fixture-shell";
const attributionExecId = 24;

const token = "cursor-fixture-access-token";
const proto = "application/proto";
const connect = "application/connect+proto";
const join = (...parts) => Buffer.concat(parts);

function varint(value) {
  const encoded = [];
  while (value > 127) {
    encoded.push((value & 127) | 128);
    value >>>= 7;
  }
  return Buffer.from([...encoded, value]);
}

function bytes(field, value) {
  const payload = Buffer.from(value);
  return join(varint(field * 8 + 2), varint(payload.length), payload);
}

function number(field, value) {
  return join(varint(field * 8), varint(value));
}

function frame(payload, flags = 0) {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 1);
  return join(header, payload);
}

const interaction = (field, value) => frame(bytes(1, bytes(field, value)));

// ModelCallCompleted is the pinned SDK's source for usage when Stop interrupts
// the turn before TurnEnded arrives.
const stoppedUsage = interaction(
  31,
  join(bytes(1, "p8-model-call"), number(2, 7), number(3, 2), number(4, 1), number(6, 1)),
);
const finishedUsage = interaction(
  14,
  join(number(1, 12), number(2, 3), number(3, 2), number(4, 1), number(5, 1)),
);
const contextStep1 = interaction(
  31,
  join(bytes(1, "p8-ctx-1"), number(2, 1_000), number(3, 100), number(4, 200)),
);
const contextStep2 = interaction(
  31,
  join(bytes(1, "p8-ctx-2"), number(2, 4_200), number(3, 300), number(4, 900)),
);
const contextFinishedUsage = interaction(
  14,
  join(number(1, 5_200), number(2, 400), number(3, 1_100), number(4, 0)),
);

function telemetryReadUpdate(status, text, workspace) {
  const args = bytes(1, bytes(1, join(Buffer.from(workspace), Buffer.from("/cursor-canary.sh"))));
  const result = text === undefined ? Buffer.alloc(0) : bytes(2, bytes(1, bytes(1, text)));
  return interaction(status, join(bytes(1, "p8-read"), bytes(2, bytes(8, join(args, result)))));
}

function fields(body) {
  let offset = 0;
  const result = {};
  function readVarint() {
    for (let shift = 0, value = 0; offset < body.length && shift <= 28; shift += 7) {
      const next = body[offset++];
      value += (next & 127) * 2 ** shift;
      if (next < 128) return value;
    }
    throw new Error("Invalid fixture protobuf varint");
  }
  while (offset < body.length) {
    const tag = readVarint();
    assert.ok(tag >= 8, "Invalid fixture protobuf field");
    if (tag % 8 === 0) {
      result[tag >> 3] = readVarint();
    } else {
      assert.equal(tag % 8, 2, "Unexpected fixture protobuf wire type");
      const length = readVarint();
      const end = offset + length;
      assert.ok(end <= body.length, "Truncated fixture protobuf field");
      result[tag >> 3] = body.subarray(offset, end);
      offset = end;
    }
  }
  return result;
}

const emptyRoutes = new Set([
  "POST /aiserver.v1.AiService/AvailableModels",
  "POST /aiserver.v1.ServerConfigService/GetServerConfig",
  "POST /aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam",
  "POST /aiserver.v1.DashboardService/GetTeamReposOrEmptyIfNotInTeam",
  "POST /aiserver.v1.AnalyticsService/TrackEvents",
]);

// SDK 1.6.1 waits for a checkpoint naming the tool before running its executor.
function toolCheckpoint(toolCallId) {
  const message = JSON.stringify({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId }],
  });
  return frame(bytes(3, bytes(4, message)));
}

// These field numbers are the SDK 1.4.2 loopback contract. Shell execution
// requires both the command and the model-supplied parsed command.
function shellMessages(workspace, script = "cursor-canary.sh") {
  const arg = (value) => bytes(2, join(bytes(1, "word"), bytes(2, value)));
  const command = "sh " + script;
  const parsed = join(bytes(2, join(bytes(1, "sh"), arg(script), bytes(3, command))), number(3, 1));
  const args = join(
    bytes(1, command),
    bytes(2, workspace),
    number(3, 15000),
    bytes(4, callId),
    number(7, 1),
    bytes(8, parsed),
  );
  const update = (field, result = Buffer.alloc(0)) =>
    interaction(field, join(bytes(1, callId), bytes(2, bytes(1, join(bytes(1, args), result)))));
  return {
    started: update(2),
    execute: frame(bytes(2, join(number(1, 23), bytes(15, callId), bytes(2, args)))),
    finished: (result) => update(3, bytes(2, result)),
  };
}

export async function startBackend(
  workspace,
  { allowCodexPrewarm, selectSkillTurn, models, p5, inspectRequest, checkCommitAttribution },
) {
  const shell = shellMessages(workspace);
  const stoppedShell = shellMessages(workspace, "p8-held.sh");
  const protectedShell = shellMessages(workspace, "p5-protected.sh");
  const skillShell = shellMessages(workspace, "cursor-selected-canary.sh");
  const streams = new Map();
  const initialRequests = new Map();
  const failures = [];
  let runs = 0;
  let shellReplies = 0;
  let attributionContext;
  const nextSteer = [];
  const steers = [];
  const wire = [];
  const usageEvents = [];

  function sendSteerAck(key, injection, send) {
    const payload = fields(injection);
    const id = payload[1].toString();
    const user = fields(payload[3])[1];
    const text = fields(user)[1].toString();
    const expected = nextSteer.shift();
    assert.ok(expected, "Unexpected native steer request");
    assert.equal(text, expected.text);
    const stream = streams.get(key)?.response;
    assert.ok(stream && !stream.writableEnded, "Steer has no active native run");
    steers.push({ text, outcome: expected.outcome });
    send(proto);
    // The pinned SDK maps context injection delivery to native ownership
    // and an explicit rejection to a client-owned follow-up.
    if (expected.outcome === "delivered") stream.write(interaction(6, bytes(1, user)));
    stream.write(
      interaction(
        23,
        join(
          bytes(1, id),
          bytes(
            2,
            expected.outcome === "delivered"
              ? bytes(2, number(1, 1))
              : bytes(5, bytes(1, "fixture fallback")),
          ),
        ),
      ),
    );
  }

  function prepareShellResponse(response, request) {
    if (request?.includes("Run the shell canary.")) {
      response.write(telemetryReadUpdate(2, undefined, workspace));
      response.write(telemetryReadUpdate(7, "P8_READ_PROGRESS", workspace));
      response.write(telemetryReadUpdate(3, "P8_READ_COMPLETED", workspace));
    }
    if (request?.includes("PASEO_P8_STOPPED")) {
      response.write(stoppedUsage);
      return stoppedShell;
    }
    if (request?.includes("PASEO_P8_CONTEXT")) {
      const convMatch = /agent-[0-9a-f-]{36}/i.exec(request.toString("latin1"));
      if (convMatch) {
        usageEvents.push({
          usageEventId: "fixture-cost-event-" + usageEvents.length,
          timestamp: String(Date.now()),
          conversationId: convMatch[0],
          chargedCents: 147,
          tokenUsage: {
            inputTokens: 10_000,
            outputTokens: 2_000,
            cacheReadTokens: 80_000,
            totalCents: 150,
          },
        });
      }
      response.write(contextStep1);
      return shell;
    }
    return request && selectSkillTurn?.(request) ? skillShell : shell;
  }

  function startShellIfReady(key) {
    const stream = streams.get(key);
    const request = initialRequests.get(key);
    if (
      !stream ||
      ((selectSkillTurn || p5 || inspectRequest) && !request) ||
      stream.shell ||
      stream.p5
    )
      return;
    initialRequests.delete(key);
    const p5Turn =
      p5 &&
      request &&
      selectP5Turn(request, { bytes, frame, number, fields, concat: join, toolCheckpoint });
    if (p5Turn) {
      stream.p5 = p5Turn;
      p5Turn.start(stream.response);
      return;
    }
    stream.isContextTurn = Boolean(request?.includes("PASEO_P8_CONTEXT"));
    stream.shell = prepareShellResponse(stream.response, request);
    if (checkCommitAttribution && request?.includes("Run the shell canary.")) {
      stream.response.write(frame(bytes(2, join(number(1, attributionExecId), bytes(10, "")))));
    } else {
      startShell(stream);
    }
  }

  function startShell({ response, shell: command }) {
    response.write(command.started);
    response.write(toolCheckpoint(callId));
    response.write(command.execute);
  }

  function handleBidiAppend(body, send) {
    const outer = fields(body);
    const nested = outer[4] ?? Buffer.from(outer[1]?.toString() ?? "", "hex");
    const client = fields(nested);
    if (models && Buffer.isBuffer(client[1])) wire.push(client[1]);
    if ((selectSkillTurn || p5 || inspectRequest) && client[1]) {
      // RunSSE only carries the request ID. The initial run action and its
      // selected context, including images, arrive on the BidiAppend channel.
      const key = fields(outer[2])[1].toString();
      initialRequests.set(key, client[1]);
      startShellIfReady(key);
      return send(proto);
    }
    const injection = client[4] && fields(client[4])[19];
    if (injection) {
      const key = fields(outer[2])[1].toString();
      sendSteerAck(key, injection, send);
      return;
    }
    const exec = client[2];
    const reply = exec && fields(exec);
    if (!reply) return send(proto);
    const key = fields(outer[2])[1].toString();
    return handleExecReply(streams.get(key), reply, send);
  }

  function handleExecReply(active, reply, send) {
    const result = reply[2];
    const stream = active?.response;
    if (reply[10] && reply[1] === attributionExecId) {
      assert.ok(active?.shell && stream && !stream.writableEnded);
      const success = fields(reply[10])[1];
      assert.ok(success, "Cursor SDK request context failed");
      const context = fields(fields(success)[1]);
      attributionContext = {
        commit: context[26]?.toString(),
        pullRequest: context[27]?.toString(),
      };
      send(proto);
      startShell(active);
      return;
    }
    if (active?.p5 && !active.shell) {
      assert.ok(stream && !stream.writableEnded, "MCP reply has no active run");
      send(proto);
      const action = active.p5.reply(reply, stream);
      if (action === "finish") finish(stream);
      if (action === "protected") {
        active.shell = protectedShell;
        startShell(active);
      }
      return;
    }
    if (!result) return send(proto);
    assert.ok(stream && !stream.writableEnded, "Shell reply has no active run");
    const decoded = fields(result);
    assert.ok(Buffer.isBuffer(decoded[1]), "SDK shell did not report success");
    assert.ok(
      Object.keys(decoded).every((field) => field === "1" || field === "101"),
      "Unexpected SDK shell result case",
    );
    shellReplies++;
    send(proto);
    stream.write(active.shell.finished(result));
    if (active.isContextTurn) {
      stream.write(contextStep2);
      stream.write(interaction(1, bytes(1, assistantText)));
      stream.write(contextFinishedUsage);
      stream.end(frame(Buffer.from("{}"), 2));
      return;
    }
    if (checkCommitAttribution) {
      // Auto-compaction stores the summary in a checkpoint archive. The
      // completed SDK message carries only status, even on success.
      const archive = bytes(2, "Keep the shell canary.");
      const id = createHash("sha256").update(archive).digest();
      stream.write(interaction(10, ""));
      stream.write(
        frame(bytes(4, join(number(1, 25), bytes(3, join(bytes(1, id), bytes(2, archive)))))),
      );
      stream.write(frame(bytes(3, bytes(13, id))));
      stream.write(interaction(11, ""));
    }
    finish(stream);
  }

  function finish(stream) {
    stream.write(interaction(1, bytes(1, assistantText)));
    stream.write(finishedUsage);
    stream.end(frame(Buffer.from("{}"), 2));
    return;
  }

  const server = createServer(async (request, response) => {
    const route = `${request.method} ${request.url}`;
    const send = (type, payload) => response.writeHead(200, { "content-type": type }).end(payload);
    const auth = (value) => assert.equal(request.headers.authorization, `Bearer ${value}`);
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = join(...chunks);
      switch (route) {
        case "GET /codex/v1/responses":
          assert.ok(allowCodexPrewarm, "Unexpected Codex prewarm in the routine fixture");
          assert.equal(request.headers.upgrade, "websocket");
          assert.equal(request.headers.authorization, undefined);
          console.log("PASS refused unauthenticated Codex prewarm handshake on loopback");
          return response.writeHead(403).end();
        case "POST /auth/exchange_user_api_key":
          auth(apiKey);
          return send("application/json", JSON.stringify({ accessToken: token }));
        case "GET /v1/models":
          auth(apiKey);
          return send(
            "application/json",
            JSON.stringify({ items: models ?? [{ id: model, displayName: model }] }),
          );
        case "POST /aiserver.v1.DashboardService/GetUserPrivacyMode":
          return send(proto, number(1, 1));
        case "POST /aiserver.v1.DashboardService/GetFilteredUsageEvents": {
          auth(token);
          const req = JSON.parse(body.toString("utf8") || "{}");
          const start = Number(req.startDate ?? 0);
          const end = Number(req.endDate ?? Number.MAX_SAFE_INTEGER);
          const filtered = usageEvents.filter((event) => {
            const ts = Number(event.timestamp);
            return ts >= start && ts <= end;
          });
          return send(
            "application/json",
            JSON.stringify({
              usageEventsDisplay: filtered,
              totalUsageEventsCount: filtered.length,
            }),
          );
        }
        case "POST /aiserver.v1.AnalyticsService/BootstrapStatsig":
          return send("application/json", "{}");
        case "POST /agent.v1.AgentService/RunSSE": {
          auth(token);
          assert.equal(request.headers["content-type"], connect);
          assert.equal(body[0], 0);
          assert.equal(body.readUInt32BE(1), body.length - 5);
          const key = fields(body.subarray(5))[1]?.toString();
          assert.ok(key, "Missing fixture run key");
          assert.ok(!streams.has(key), "Duplicate fixture run key");
          if (inspectRequest) {
            const excluded = String(request.headers["x-cursor-agent-exclude-tools"]).split(",");
            assert.ok(
              excluded.includes("task_tool_call"),
              "Cursor must delegate through Paseo chats",
            );
          }
          runs++;
          streams.set(key, { response });
          response.on("close", () => {
            streams.delete(key);
            initialRequests.delete(key);
          });
          response.writeHead(200, { "content-type": connect });
          response.flushHeaders();
          startShellIfReady(key);
          return;
        }
        case "POST /aiserver.v1.BidiService/BidiAppend":
          return handleBidiAppend(body, send);
        default:
          if (emptyRoutes.has(route)) return send(proto);
          throw new Error("Unexpected loopback route");
      }
    } catch (error) {
      failures.push(`${route}: ${error.message}`);
      if (response.headersSent) response.destroy();
      else response.writeHead(400).end("Cursor fixture mismatch");
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    get wireCount() {
      return wire.length;
    },
    wire(start, end) {
      return wire.slice(start, end);
    },
    get runs() {
      return runs;
    },
    get attributionContext() {
      return attributionContext;
    },
    get shellReplies() {
      return shellReplies;
    },
    expectSteer(text, outcome) {
      nextSteer.push({ text, outcome });
    },
    get steers() {
      return steers.slice();
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      assert.deepEqual(nextSteer, [], "Expected SDK steer requests were not received");
      assert.deepEqual(
        failures,
        [],
        "Cursor fixture received unexpected requests or invalid frames",
      );
    },
  };
}
