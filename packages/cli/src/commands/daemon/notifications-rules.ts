import { Command } from "commander";
import { ReplyRuleSchema, type ReplyRule } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectToDaemon } from "../../utils/client.js";
import { requireFeature } from "../git/run.js";
import {
  withOutput,
  type AnyCommandResult,
  type CommandError,
  type CommandOptions,
  type ListResult,
  type OutputSchema,
  type OutputOptions,
  type SingleResult,
} from "../../output/index.js";

interface ReplyRulesResult {
  replyRules: ReplyRule[];
}

const replyRulesSchema = {
  idField: () => "replyRules",
  columns: [],
  renderHuman: (commandResult: AnyCommandResult<ReplyRulesResult>, _options: OutputOptions) =>
    JSON.stringify(commandResult.data, null, 2),
};

function result(replyRules: ReplyRule[]): SingleResult<ReplyRulesResult> {
  return {
    type: "single" as const,
    data: { replyRules },
    schema: replyRulesSchema,
  };
}

export async function runGetNotificationRulesCommand(
  options: CommandOptions,
): Promise<SingleResult<ReplyRulesResult>> {
  const response = await withDaemon(
    options,
    (client) => client.getDaemonNotificationRules(),
    "REPLY_RULES_GET_FAILED",
  );
  return result(response.replyRules);
}

export async function runSetNotificationRulesCommand(
  raw: string,
  options: CommandOptions,
): Promise<SingleResult<ReplyRulesResult>> {
  const replyRules = parseReplyRules(raw);
  const response = await withDaemon(
    options,
    (client) => client.setDaemonNotificationRules(replyRules),
    "REPLY_RULES_SET_FAILED",
  );
  return result(response.replyRules);
}

export async function runClearNotificationRulesCommand(
  options: CommandOptions,
): Promise<SingleResult<ReplyRulesResult>> {
  const response = await withDaemon(
    options,
    (client) => client.setDaemonNotificationRules([]),
    "REPLY_RULES_CLEAR_FAILED",
  );
  return result(response.replyRules);
}

type DeviceTest = Awaited<ReturnType<DaemonClient["sendTestPushToDevices"]>>[number];

const deviceTestSchema: OutputSchema<DeviceTest> = {
  idField: "tokenSuffix",
  columns: [
    { header: "DEVICE TOKEN", field: (row) => `…${row.tokenSuffix}` },
    { header: "OUTCOME", field: "outcome" },
    { header: "ERROR", field: (row) => row.error ?? "-" },
  ],
};

/** `accepted` means the push service took it, which does not prove the device showed it. */
export async function runTestNotificationCommand(
  options: CommandOptions,
): Promise<ListResult<DeviceTest>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    requireFeature(client, "pushDevicesTest");
    const devices = await client.sendTestPushToDevices();
    if (devices.length === 0)
      throw {
        code: "NO_PUSH_DEVICES",
        message:
          "No device is registered for push notifications. Open Paseo on the phone and connect it to this host.",
      } satisfies CommandError;
    const failed = devices.some((device) => device.outcome === "failed");
    return {
      type: "list",
      data: devices,
      schema: deviceTestSchema,
      ...(failed ? { exitCode: 1 as const } : {}),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function parseReplyRules(raw: string): ReplyRule[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "INVALID_REPLY_RULES_JSON",
      message: "Reply rules must be a valid JSON array.",
      details: message,
    } satisfies CommandError;
  }
  try {
    return z.array(ReplyRuleSchema).parse(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "INVALID_REPLY_RULES_JSON",
      message: "Reply rules must be an array of objects with source and flags strings.",
      details: message,
    } satisfies CommandError;
  }
}

async function withDaemon<T>(
  options: CommandOptions,
  operation: (client: Awaited<ReturnType<typeof connectToDaemon>>) => Promise<T>,
  failureCode: string,
): Promise<T> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    return await operation(client);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("Update the host to manage daemon-wide notification rules.")) {
      throw { code: "DAEMON_UPDATE_REQUIRED", message } satisfies CommandError;
    }
    throw { code: failureCode, message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function daemonNotificationRulesCommand(): Command {
  const notifications = new Command("notifications").description(
    "Manage daemon-wide reply notification rules and test push delivery",
  );
  addJsonAndDaemonHostOptions(
    notifications
      .command("test")
      .description("Send a test push notification to every device registered with the host"),
  ).action(
    withOutput((options: CommandOptions, _command: Command) => runTestNotificationCommand(options)),
  );
  const rules = notifications.command("rules").description("Manage reply filtering rules");

  addJsonAndDaemonHostOptions(
    rules.command("get").description("Read the current reply rules"),
  ).action(
    withOutput(async (_options: CommandOptions, _command: Command) => {
      return runGetNotificationRulesCommand(_options);
    }),
  );

  addJsonAndDaemonHostOptions(
    rules
      .command("set <rules-json>")
      .description(
        'Replace all reply rules with a JSON array. Example: paseo daemon notifications rules set \'[{"source":"^No news\\\\.$","flags":"u"}]\'',
      ),
  ).action(
    withOutput(async (raw: string, options: CommandOptions, _command: Command) => {
      return runSetNotificationRulesCommand(raw, options);
    }),
  );

  addJsonAndDaemonHostOptions(
    rules.command("clear").description("Remove all reply filtering rules"),
  ).action(
    withOutput(async (options: CommandOptions, _command: Command) => {
      return runClearNotificationRulesCommand(options);
    }),
  );

  return notifications;
}
