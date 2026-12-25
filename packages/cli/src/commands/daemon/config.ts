import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import {
  BUILTIN_TOOL_GROUPS,
  DEFAULT_DAEMON_TOOL_GROUPS,
  type MutableDaemonConfigPatch,
} from "@getpaseo/protocol/messages";
import { Command } from "commander";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import {
  readPersistedConfig,
  getPersistedConfigValue,
  editPersistedConfig,
} from "@getpaseo/server/configuration";
import { connectToDaemon } from "../../utils/client.js";
import { withOutput, type CommandOptions } from "../../output/index.js";

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /password|(?:api|private|access)[_-]?key|token|secret|authorization/i.test(key)
        ? "[redacted]"
        : redact(item),
    ]),
  );
}

export function configResult(data: Record<string, unknown>) {
  return {
    type: "single" as const,
    data,
    schema: {
      idField: () => "configuration",
      columns: [],
      renderHuman: () => JSON.stringify(data, null, 2),
    },
  };
}

function homeOf(options: CommandOptions) {
  if (options.daemonTarget.kind !== "instance")
    throw new Error("Configuration edits require --home");
  return options.daemonTarget.home;
}

async function applySaved(home: string, options: CommandOptions) {
  const nextCommand = `paseo daemon start --home ${JSON.stringify(home)}`;
  const instance = await readDaemonInstance(home);
  if (!instance?.listen)
    return configResult({
      action: "saved",
      applied: false,
      message: "Saved; not applied to a running daemon",
      nextCommand,
    });
  let client;
  try {
    client = await connectToDaemon({ target: options.daemonTarget, timeout: 1_500 });
  } catch {
    return configResult({
      action: "saved",
      applied: false,
      message: "Saved; not applied to a running daemon",
      nextCommand: `paseo daemon reload --home ${JSON.stringify(home)}`,
    });
  }
  try {
    const reload = await client.reloadDaemonConfig();
    return configResult({ action: "saved", ...reload });
  } catch (error) {
    throw { code: "CONFIG_SAVED_RELOAD_FAILED", message: `Saved; reload failed: ${String(error)}` };
  } finally {
    await client.close();
  }
}

export function daemonConfigCommand(): Command {
  const config = new Command("config").description(
    "Read or edit configuration (--home: local persisted paths; --host: remote effective paths)",
  );
  addJsonAndDaemonHostOptions(config.command("get [path]")).action(
    withOutput(async (field: string | undefined, options: CommandOptions, _command: Command) => {
      if (options.daemonTarget.kind !== "instance") {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const { config: effective } = await client.getDaemonConfig();
          const value = field
            ? field
                .split(".")
                .reduce<unknown>(
                  (object, key) =>
                    object && typeof object === "object" && Object.hasOwn(object, key)
                      ? (object as Record<string, unknown>)[key]
                      : undefined,
                  effective,
                )
            : effective;
          return configResult({
            source: "effective",
            path: field ?? null,
            set: value !== undefined,
            value:
              field &&
              /password|(?:api|private|access)[_-]?key|token|secret|authorization/i.test(field)
                ? "[redacted]"
                : redact(value),
          });
        } finally {
          await client.close();
        }
      }
      const persisted = readPersistedConfig(homeOf(options));
      const value = field ? getPersistedConfigValue(persisted, field) : persisted;
      return configResult({
        source: "configured",
        path: field ?? null,
        set: value !== undefined,
        value:
          field && /password|(?:api|private|access)[_-]?key|token|secret|authorization/i.test(field)
            ? "[redacted]"
            : redact(value),
      });
    }),
  );
  addJsonAndDaemonHostOptions(config.command("set <path> <value>"))
    .option("--string", "Interpret value literally as a string")
    .action(
      withOutput(async (field: string, raw: string, options: CommandOptions, _command: Command) => {
        let value: unknown = raw;
        if (!options.string) {
          try {
            value = JSON.parse(raw);
          } catch {
            /* Unquoted input is a string. */
          }
        }
        if (options.daemonTarget.kind !== "instance")
          return remoteConfigEdit(field, { value }, options);
        editPersistedConfig(homeOf(options), field, { value });
        return applySaved(homeOf(options), options);
      }),
    );
  addJsonAndDaemonHostOptions(config.command("unset <path>")).action(
    withOutput(async (field: string, options: CommandOptions, _command: Command) => {
      if (options.daemonTarget.kind !== "instance")
        return remoteConfigEdit(field, { unset: true }, options);
      editPersistedConfig(homeOf(options), field, { unset: true });
      return applySaved(homeOf(options), options);
    }),
  );
  return config;
}

interface HostSwitch {
  fallback: boolean;
  patch: (enabled: boolean) => MutableDaemonConfigPatch;
}

const toolGroupSwitch = (group: (typeof BUILTIN_TOOL_GROUPS)[number]): HostSwitch => ({
  fallback: DEFAULT_DAEMON_TOOL_GROUPS[group],
  patch: (enabled) => ({ tools: { groups: { [group]: enabled } } }),
});

// These switches go through the same patch as the app's settings screen. It updates the live tool
// settings together with their older aliases; a raw path edit would save one and leave the other.
const HOST_SWITCHES = new Map<string, HostSwitch>([
  ["relay.keepAwake", { fallback: false, patch: (enabled) => ({ relay: { keepAwake: enabled } }) }],
  ["tools.enabled", { fallback: true, patch: (enabled) => ({ tools: { enabled } }) }],
  ...BUILTIN_TOOL_GROUPS.map((group) => [`tools.groups.${group}`, toolGroupSwitch(group)] as const),
  // The alias older hosts understand; current hosts apply it to tools.groups.browser too.
  [
    "browserTools.enabled",
    {
      fallback: DEFAULT_DAEMON_TOOL_GROUPS.browser,
      patch: (enabled) => ({ browserTools: { enabled } }),
    },
  ],
]);
const HOST_SWITCH_ROOTS = new Set(["relay", "tools", "browserTools"]);

function hostSwitchPatch(
  path: string,
  edit: { value?: unknown; unset?: boolean },
): MutableDaemonConfigPatch | null {
  const root = path.split(".")[0]!;
  if (!HOST_SWITCH_ROOTS.has(root)) return null;
  const setting = HOST_SWITCHES.get(path);
  if (!setting) {
    const paths = [...HOST_SWITCHES.keys()].filter((key) => key.startsWith(`${root}.`));
    throw new Error(`Cannot edit ${path} on a remote host. Edit one of: ${paths.join(", ")}`);
  }
  const value = edit.unset ? setting.fallback : edit.value;
  if (typeof value !== "boolean") throw new Error(`${path} must be true or false`);
  return setting.patch(value);
}

export async function remoteConfigEdit(
  path: string,
  edit: { value?: unknown; unset?: boolean },
  options: CommandOptions,
) {
  const patch = hostSwitchPatch(path, edit);
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    // COMPAT(daemonConfigEdit): added in v0.27.0, remove gate after 2027-05-14 once daemon floor supports edits.
    const features = client.getLastServerInfoMessage()?.features;
    if (features?.daemonConfigEdit !== true)
      throw new Error("Update the host to edit remote configuration");
    if (path === "relay.keepAwake" && features.relayKeepAwake !== true)
      throw new Error("This host cannot stay awake for the relay; only macOS hosts can");
    // COMPAT(daemonToolsConfig): older hosts ignore a tools patch and still report success.
    if (path.startsWith("tools.") && features.daemonToolsConfig !== true)
      throw new Error("Update the host to edit its tool settings");
    const { config } = patch
      ? await client.patchDaemonConfig(patch)
      : await client.editDaemonConfig(path, edit);
    const value = path
      .split(".")
      .reduce<unknown>(
        (object, key) =>
          object && typeof object === "object" && Object.hasOwn(object, key)
            ? (object as Record<string, unknown>)[key]
            : undefined,
        config,
      );
    return configResult({
      action: edit.unset ? "unset" : "set",
      path,
      saved: true,
      source: "effective",
      value: /password|(?:api|private|access)[_-]?key|token|secret|authorization/i.test(path)
        ? "[redacted]"
        : redact(value),
    });
  } finally {
    await client.close();
  }
}
