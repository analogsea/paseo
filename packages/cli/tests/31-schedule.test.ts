#!/usr/bin/env npx tsx

import assert from "node:assert";
import { createPaseoClient } from "@getpaseo/client";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createE2ETestContext } from "./helpers/test-daemon.ts";

function assertExpiryDuration(
  schedule: { expiresAt: string },
  requestAt: number,
  durationMs: number,
) {
  const expiry = Date.parse(schedule.expiresAt);
  assert.ok(
    expiry >= requestAt + durationMs && expiry <= Date.now() + durationMs,
    schedule.expiresAt,
  );
}

console.log("=== Schedule Command Tests ===\n");

const ctx = await createE2ETestContext({ timeout: 30000 });
const legacySdk = createPaseoClient({ url: `${ctx.wsUrl}/ws`, reconnect: { enabled: false } });

try {
  {
    console.log("Test 1: schedule create/ls/inspect/pause/resume/delete work");
    const created = await ctx.paseo(
      [
        "schedule",
        "create",
        "Review new PRs",
        "--every",
        "5m",
        "--name",
        "review-prs",
        "--provider",
        "claude",
        "--cwd",
        ctx.workDir,
        "--json",
      ],
      { timeout: 30000 },
    );
    assert.strictEqual(created.exitCode, 0, created.stderr);
    const createdJson = JSON.parse(created.stdout);
    assert.strictEqual(createdJson.name, "review-prs");
    assert.strictEqual(createdJson.cadence, "cron:*/5 * * * *");
    assert(
      typeof createdJson.target === "string" &&
        (createdJson.target.startsWith("agent:") || createdJson.target === "new-agent:claude"),
      created.stdout,
    );

    const listed = await ctx.paseo(["schedule", "ls", "--json"]);
    assert.strictEqual(listed.exitCode, 0, listed.stderr);
    const listedJson = JSON.parse(listed.stdout);
    assert(Array.isArray(listedJson), listed.stdout);
    assert(
      listedJson.some((item: { id: string }) => item.id === createdJson.id),
      listed.stdout,
    );

    const inspected = await ctx.paseo(["schedule", "inspect", createdJson.id, "--json"]);
    assert.strictEqual(inspected.exitCode, 0, inspected.stderr);
    const inspectedJson = JSON.parse(inspected.stdout);
    assert.strictEqual(inspectedJson.status, "active");
    assert.strictEqual(inspectedJson.prompt, "Review new PRs");

    const paused = await ctx.paseo(["schedule", "pause", createdJson.id, "--json"]);
    assert.strictEqual(paused.exitCode, 0, paused.stderr);
    assert.strictEqual(JSON.parse(paused.stdout).status, "paused");

    const resumed = await ctx.paseo(["schedule", "resume", createdJson.id, "--json"]);
    assert.strictEqual(resumed.exitCode, 0, resumed.stderr);
    assert.strictEqual(JSON.parse(resumed.stdout).status, "active");

    const deleted = await ctx.paseo(["schedule", "delete", createdJson.id, "--json"]);
    assert.strictEqual(deleted.exitCode, 0, deleted.stderr);
    assert.strictEqual(JSON.parse(deleted.stdout).id, createdJson.id);
    console.log("schedule commands work\n");
  }

  {
    console.log("Test 1b: schedule create accepts provider/model syntax for new-agent runs");
    const created = await ctx.paseo(
      [
        "schedule",
        "create",
        "Refactor the API layer",
        "--every",
        "10m",
        "--provider",
        "codex/gpt-5.4",
        "--thinking",
        "high",
        "--cwd",
        ctx.workDir,
        "--json",
      ],
      { timeout: 30000 },
    );
    assert.strictEqual(created.exitCode, 0, created.stderr);
    const createdJson = JSON.parse(created.stdout);
    assert.strictEqual(createdJson.target, "new-agent:codex/gpt-5.4");

    const inspected = await ctx.paseo(["schedule", "inspect", createdJson.id, "--json"]);
    assert.strictEqual(inspected.exitCode, 0, inspected.stderr);
    const inspectedJson = JSON.parse(inspected.stdout);
    assert.strictEqual(inspectedJson.target.config.provider, "codex");
    assert.strictEqual(inspectedJson.target.config.model, "gpt-5.4");
    assert.strictEqual(inspectedJson.target.config.thinkingOptionId, "high");

    const updated = await ctx.paseo([
      "schedule",
      "update",
      createdJson.id,
      "--model",
      "gpt-5.4-mini",
      "--json",
    ]);
    assert.strictEqual(updated.exitCode, 0, updated.stderr);
    assert.deepStrictEqual(JSON.parse(updated.stdout).target.config, {
      ...inspectedJson.target.config,
      model: "gpt-5.4-mini",
    });

    const deleted = await ctx.paseo(["schedule", "delete", createdJson.id, "--json"]);
    assert.strictEqual(deleted.exitCode, 0, deleted.stderr);
    console.log("schedule provider/model syntax works\n");
  }

  {
    console.log("Test 1c: schedule create rejects provider with self target");
    const result = await ctx.paseo(
      [
        "schedule",
        "create",
        "Conflicting schedule",
        "--every",
        "5m",
        "--target",
        "self",
        "--provider",
        "codex/gpt-5.4",
        "--cwd",
        ctx.workDir,
      ],
      { timeout: 30000 },
    );
    assert.notStrictEqual(result.exitCode, 0, "should fail for self target with provider");
    const output = result.stdout + result.stderr;
    assert(
      output.includes("can only be used with a new-agent target"),
      "should explain provider target mismatch",
    );
    console.log("schedule rejects provider with self target\n");
  }

  {
    console.log("Test 1d: schedule update clears limits with negated flags");
    const created = await ctx.paseo([
      "schedule",
      "create",
      "Review scheduled work",
      "--cron",
      "0 0 1 1 *",
      "--provider",
      "claude",
      "--cwd",
      ctx.workDir,
      "--max-runs",
      "3",
      "--expires-in",
      "1h",
      "--json",
    ]);
    assert.strictEqual(created.exitCode, 0, created.stderr);
    const { id } = JSON.parse(created.stdout);

    const inspect = async () => {
      const result = await ctx.paseo(["schedule", "inspect", id, "--json"]);
      assert.strictEqual(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const initial = await inspect();
    assert.strictEqual(initial.maxRuns, 3);
    assert.strictEqual(typeof initial.expiresAt, "string");

    const renamed = await ctx.paseo([
      "schedule",
      "update",
      id,
      "--name",
      "renamed-review",
      "--json",
    ]);
    assert.strictEqual(renamed.exitCode, 0, renamed.stderr);
    const afterRename = await inspect();
    assert.strictEqual(afterRename.name, "renamed-review");
    assert.strictEqual(afterRename.maxRuns, initial.maxRuns);
    assert.strictEqual(afterRename.expiresAt, initial.expiresAt);

    const clearedMaxRuns = await ctx.paseo(["schedule", "update", id, "--no-max-runs", "--json"]);
    assert.strictEqual(clearedMaxRuns.exitCode, 0, clearedMaxRuns.stderr);
    const withoutMaxRuns = await inspect();
    assert.strictEqual(withoutMaxRuns.maxRuns, null);
    assert.strictEqual(withoutMaxRuns.expiresAt, initial.expiresAt);

    const clearedExpiration = await ctx.paseo([
      "schedule",
      "update",
      id,
      "--no-expires-in",
      "--json",
    ]);
    assert.strictEqual(clearedExpiration.exitCode, 0, clearedExpiration.stderr);
    const withoutExpiration = await inspect();
    assert.strictEqual(withoutExpiration.maxRuns, null);
    assert.strictEqual(withoutExpiration.expiresAt, null);

    const updatedLimits = await ctx.paseo([
      "schedule",
      "update",
      id,
      "--max-runs",
      "5",
      "--expires-in",
      "2h",
      "--json",
    ]);
    assert.strictEqual(updatedLimits.exitCode, 0, updatedLimits.stderr);
    const withLimits = await inspect();
    assert.strictEqual(withLimits.maxRuns, 5);
    assert.strictEqual(typeof withLimits.expiresAt, "string");

    const clearedBoth = await ctx.paseo([
      "schedule",
      "update",
      id,
      "--no-max-runs",
      "--no-expires-in",
      "--json",
    ]);
    assert.strictEqual(clearedBoth.exitCode, 0, clearedBoth.stderr);
    const withoutLimits = await inspect();
    assert.strictEqual(withoutLimits.maxRuns, null);
    assert.strictEqual(withoutLimits.expiresAt, null);

    const deleted = await ctx.paseo(["schedule", "delete", id, "--json"]);
    assert.strictEqual(deleted.exitCode, 0, deleted.stderr);
    console.log("schedule update clears limits\n");
  }

  {
    console.log("Test 1d-2: schedule create and update set archive on finish");
    const inspect = async (id: string) => {
      const result = await ctx.paseo(["schedule", "inspect", id, "--json"]);
      assert.strictEqual(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const createWith = async (...flags: string[]) => {
      const result = await ctx.paseo([
        "schedule",
        "create",
        "Daily report",
        "--cron",
        "0 0 1 1 *",
        "--provider",
        "claude",
        "--cwd",
        ctx.workDir,
        ...flags,
        "--json",
      ]);
      assert.strictEqual(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout).id as string;
    };

    const defaultId = await createWith();
    assert.strictEqual((await inspect(defaultId)).target.config.archiveOnFinish, undefined);
    const defaultRows = await ctx.paseo(["schedule", "inspect", defaultId]);
    assert.match(defaultRows.stdout, /ArchiveOnFinish\s+true/);

    const kept = await ctx.paseo(["schedule", "update", defaultId, "--no-archive-on-finish"]);
    assert.strictEqual(kept.exitCode, 0, kept.stderr);
    assert.match(kept.stdout, /ArchiveOnFinish\s+false/);
    assert.strictEqual((await inspect(defaultId)).target.config.archiveOnFinish, false);

    const archived = await ctx.paseo(["schedule", "update", defaultId, "--archive-on-finish"]);
    assert.strictEqual(archived.exitCode, 0, archived.stderr);
    assert.strictEqual((await inspect(defaultId)).target.config.archiveOnFinish, true);

    const keptId = await createWith("--no-archive-on-finish");
    assert.strictEqual((await inspect(keptId)).target.config.archiveOnFinish, false);

    for (const id of [defaultId, keptId]) {
      const deleted = await ctx.paseo(["schedule", "delete", id, "--json"]);
      assert.strictEqual(deleted.exitCode, 0, deleted.stderr);
    }
    console.log("schedule archive on finish flags work\n");
  }

  {
    console.log("Test 1e: compatibility agent-target schedules remain deletable");
    await legacySdk.connect();
    const legacyWorkspace = await legacySdk.workspaces.open(ctx.workDir);
    const legacyAgent = await legacyWorkspace.agents.create({
      config: { provider: "claude/haiku" },
    });
    const created = await ctx.paseo(
      [
        "schedule",
        "create",
        "Legacy heartbeat",
        "--cron",
        "0 0 1 1 *",
        "--target",
        legacyAgent.id,
        "--cwd",
        ctx.workDir,
        "--json",
      ],
      { timeout: 30000 },
    );
    assert.strictEqual(created.exitCode, 0, created.stderr);
    const createdJson = JSON.parse(created.stdout);
    assert.ok(createdJson.target.startsWith("agent:"));

    const deleted = await ctx.paseo(["heartbeat", "delete", createdJson.id, "--json"], {
      env: { PASEO_AGENT_ID: legacyAgent.id },
    });
    assert.strictEqual(deleted.exitCode, 0, deleted.stderr);
    assert.strictEqual(JSON.parse(deleted.stdout).id, createdJson.id);
    console.log("compatibility agent-target schedules remain deletable\n");
  }
  {
    const sdk = createPaseoClient({ url: `${ctx.wsUrl}/ws`, reconnect: { enabled: false } });
    try {
      await sdk.connect();
      const workspace = await sdk.workspaces.open(ctx.workDir);
      const caller = await workspace.agents.create({ config: { provider: "claude/haiku" } });
      const other = await workspace.agents.create({ config: { provider: "claude/haiku" } });
      async function cli(args: string[], agentId = caller.id) {
        const result = await ctx.paseo([...args, "--json"], { env: { PASEO_AGENT_ID: agentId } });
        assert.equal(result.exitCode, 0, result.stderr);
        return JSON.parse(result.stdout);
      }
      const scheduleRequestAt = Date.now();
      const created = await cli([
        "schedule",
        "create",
        "Field parity",
        "--cron",
        "0 0 1 1 *",
        "--no-archive-on-finish",
        "--expires-in",
        "1h13d",
      ]);
      assert.equal(created.schedule.target.config.archiveOnFinish, false);
      assertExpiryDuration(created.schedule, scheduleRequestAt, (13 * 24 + 1) * 60 * 60 * 1000);
      const id = created.id;
      await cli([
        "schedule",
        "update",
        id,
        "--thinking",
        "high",
        "--isolation",
        "worktree",
        "--archive-on-finish",
      ]);
      let inspected = await cli(["schedule", "inspect", id]);
      assert.equal(inspected.target.config.thinkingOptionId, "high");
      assert.equal(inspected.target.config.isolation, "worktree");
      assert.equal(inspected.target.config.archiveOnFinish, true);
      await cli(["schedule", "update", id, "--clear-thinking", "--no-archive-on-finish"]);
      await cli(["schedule", "update", id, "--name", "Preserve false"]);
      inspected = await cli(["schedule", "inspect", id]);
      assert.equal(inspected.target.config.thinkingOptionId, undefined);
      assert.equal(inspected.target.config.archiveOnFinish, false);
      await cli(["schedule", "pause", id]);
      assert.ok(
        (await cli(["schedule", "ls", "--status", "active"])).some(
          (entry: { id: string }) => entry.id === id,
        ),
      );
      assert.ok(
        !(await cli(["schedule", "ls", "--status", "ended"])).some(
          (entry: { id: string }) => entry.id === id,
        ),
      );
      const heartbeatRequestAt = Date.now();
      const own = await cli([
        "heartbeat",
        "create",
        "Own",
        "--cron",
        "0 0 1 1 *",
        "--expires-in",
        "7d",
      ]);
      assertExpiryDuration(own.schedule, heartbeatRequestAt, 7 * 24 * 60 * 60 * 1000);
      const foreign = await cli([
        "heartbeat",
        "create",
        "Foreign",
        "--cron",
        "0 0 1 1 *",
        "--agent",
        other.id,
      ]);
      const listed = await cli(["heartbeat", "ls"]);
      assert.deepEqual(
        listed.map((entry: { id: string }) => entry.id),
        [own.id],
      );
      const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
      assert.deepEqual(ids(await cli(["heartbeat", "ls", "--agent", other.id])), [foreign.id]);
      // --all needs no calling agent, and leaves new-agent schedules out.
      assert.deepEqual(
        ids(await cli(["heartbeat", "ls", "--all"], "")),
        [own.id, foreign.id].sort(),
      );
      const gone = await workspace.agents.create({ config: { provider: "claude/haiku" } });
      await cli(["agent", "archive", gone.id]);
      const create = ["heartbeat", "create", "Rejected", "--cron", "0 0 1 1 *"];
      for (const [args, message, agentId] of [
        [["heartbeat", "ls"], /Pass --agent/, ""],
        [create, /Pass --agent/, ""],
        [[...create, "--agent", " "], /--agent needs an agent ID/, caller.id],
        [[...create, "--expires-in", ""], /Invalid duration format/, caller.id],
        [[...create, "--agent", gone.id], /is archived/, caller.id],
        [["heartbeat", "ls", "--all", "--agent", other.id], /not both/, caller.id],
      ] as const) {
        const result = await ctx.paseo([...args, "--json"], { env: { PASEO_AGENT_ID: agentId } });
        assert.notEqual(result.exitCode, 0, args.join(" "));
        assert.match(result.stderr, message);
      }
      assert.equal((await cli(["heartbeat", "pause", own.id])).status, "paused");
      assert.equal((await cli(["heartbeat", "resume", own.id])).status, "active");
      assert.equal((await cli(["heartbeat", "pause", foreign.id], "")).status, "paused");
      assert.equal((await cli(["heartbeat", "resume", foreign.id], "")).status, "active");
      const updated = await cli(["heartbeat", "update", foreign.id, "--cron", "0 0 2 1 *"]);
      assert.match(updated.cadence, /0 0 2 1 \*/);
      // A new-agent schedule is not a heartbeat, whoever asks.
      for (const args of [["pause"], ["resume"], ["run-once"], ["delete"]]) {
        const result = await ctx.paseo(["heartbeat", ...args, id, "--json"], {
          env: { PASEO_AGENT_ID: caller.id },
        });
        assert.notEqual(result.exitCode, 0);
        assert.match(result.stderr, /Heartbeat not found/);
      }
      for (const args of [
        ["update", foreign.id, "--name", "Rejected"],
        ["pause", foreign.id],
        ["resume", foreign.id],
        ["delete", foreign.id],
        ["run-once", foreign.id],
      ]) {
        const result = await ctx.paseo(["schedule", ...args], { env: { PASEO_AGENT_ID: "" } });
        assert.notEqual(result.exitCode, 0, args.join(" "));
        assert.match(result.stderr, /is a heartbeat.*paseo heartbeat/);
      }

      await cli(["heartbeat", "pause", own.id]);
      await cli(["heartbeat", "pause", foreign.id]);
      // A paused heartbeat can expire without a scheduler tick changing its status.
      const heartbeatPath = join(ctx.paseoHome, "schedules", `${foreign.id}.json`);
      const expiredAt = "2000-01-01T00:00:00.000Z";
      const pastRun = {
        id: "previous-run",
        scheduledFor: expiredAt,
        startedAt: expiredAt,
        endedAt: expiredAt,
        status: "succeeded",
        agentId: other.id,
        output: "Earlier result",
        error: null,
      };
      const heartbeat = JSON.parse(await readFile(heartbeatPath, "utf8"));
      const fixturePath = `${heartbeatPath}.tmp`;
      await writeFile(
        fixturePath,
        JSON.stringify({ ...heartbeat, expiresAt: expiredAt, runs: [pastRun] }),
      );
      await rename(fixturePath, heartbeatPath);

      const readOptions = { env: { PASEO_AGENT_ID: "" } };
      for (const [status, visible, all, hiddenCount] of [
        [[], [id], [id, own.id, foreign.id], 2],
        [["--status", "all"], [id], [id, own.id, foreign.id], 2],
        [["--status", "active"], [id], [id, own.id], 1],
        [["--status", "ended"], [], [foreign.id], 1],
      ] as const) {
        const [filtered, combined, human] = await Promise.all([
          ctx.paseo(["schedule", "ls", ...status, "--json"], readOptions),
          ctx.paseo(["schedule", "ls", "--all", ...status, "--json"], readOptions),
          ctx.paseo(["schedule", "ls", ...status, "--format", "cli"], readOptions),
        ]);
        assert.equal(filtered.exitCode, 0, filtered.stderr);
        assert.deepEqual(ids(JSON.parse(filtered.stdout)), [...visible].sort());
        assert.equal(filtered.stderr, "");
        assert.equal(combined.exitCode, 0, combined.stderr);
        assert.deepEqual(ids(JSON.parse(combined.stdout)), [...all].sort());
        assert.equal(combined.stderr, "");
        assert.equal(human.exitCode, 0, human.stderr);
        assert.match(
          human.stderr,
          new RegExp(
            `Schedules targeting existing agents: ${hiddenCount} hidden\\. Use --all to include them\\.`,
          ),
        );
        assert.doesNotMatch(human.stdout, /hidden/);
      }

      const [details, history, quiet] = await Promise.all([
        cli(["schedule", "inspect", foreign.id], ""),
        cli(["schedule", "logs", foreign.id], ""),
        ctx.paseo(["schedule", "ls", "--quiet"], readOptions),
      ]);
      assert.deepEqual(details.target, { type: "agent", agentId: other.id });
      assert.equal(details.prompt, "Foreign");
      assert.deepEqual(
        history.map((entry: { run: typeof pastRun }) => entry.run),
        [pastRun],
      );
      assert.equal(quiet.exitCode, 0, quiet.stderr);
      assert.equal(quiet.stderr, "");

      await cli(["heartbeat", "delete", own.id]);
      await cli(["heartbeat", "delete", foreign.id], "");
      await cli(["schedule", "delete", id]);
    } finally {
      await sdk.close();
    }
  }
} finally {
  await legacySdk.close();
  await ctx.stop();
  await rm(ctx.paseoHome, { recursive: true, force: true });
  await rm(ctx.workDir, { recursive: true, force: true });
}

console.log("=== Schedule Command Tests Passed ===");
