import { cropPng } from "./crop-png.js";
import {
  BROWSER_ELEMENT_DESCRIPTION_SCRIPT,
  BrowserElementDescriptionSchema,
  formatBrowserElementFeedback,
} from "@getpaseo/protocol/browser-automation/element-feedback";
import { access, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Command } from "commander";
import { z } from "zod";
import {
  BrowserAutomationCommandSchema,
  BrowserAutomationResultSchema,
  BrowserHostIdSchema,
  type BrowserAutomationCommand,
  type BrowserCommandExecuteResponse,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { normalizeBrowserHttpUrlInput } from "@getpaseo/protocol/browser-automation/url";
import { addJsonAndDaemonHostOptions, collectMultiple } from "../../utils/command-options.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import { resolveAgentTarget } from "../../utils/agent-target.js";
import {
  withOutput,
  type CommandError,
  type OutputSchema,
  type SingleResult,
  type CommandOptions,
} from "../../output/index.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";

type BrowserOperation = BrowserAutomationCommand["command"] | "comment";
type BrowserOutput = Record<string, unknown>;

const BrowserCommandOptionsSchema = z.record(z.string(), z.unknown());
const DaemonTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("instance"), home: z.string() }).strict(),
  z.object({ kind: z.literal("endpoint"), host: z.string() }).strict(),
]);
const BrowserOutputSchema: OutputSchema<BrowserOutput> = {
  idField: (result) => String(result.command ?? "browser"),
  columns: [
    { header: "COMMAND", field: (result) => result.command ?? "-" },
    { header: "TAB", field: (result) => result.browserId ?? result.workspaceId ?? "-" },
    { header: "RESULT", field: (result) => summarizeBrowserOutput(result) },
  ],
  renderHuman: (result) => JSON.stringify(result.data, null, 2),
};

const BrowserResultSchema = z.record(z.string(), z.unknown());

export function createBrowserCommand(): Command {
  const browser = new Command("browser").description("Control connected Paseo browser tabs");

  addBrowserAction(browser, "list-tabs", "List open browser tabs", "list_tabs", []);
  addBrowserAction(browser, "new-tab", "Open a background browser tab", "new_tab", [
    { name: "[url]", description: "Optional HTTP(S) URL (scheme-less hosts use HTTP)" },
  ]).option("--browser-host <id>", "Browser host ID from list-tabs");
  addBrowserAction(
    browser,
    "snapshot",
    "Read the current page and element references",
    "snapshot",
    [{ name: "<browser-id>", description: "Tab ID from list-tabs or new-tab" }],
  );
  addBrowserAction(browser, "click", "Click a page element", "click", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<ref>", description: "Element ref from the latest snapshot" },
  ])
    .option("--button <button>", "Mouse button (left, right, middle)", "left")
    .option("--double-click", "Click twice")
    .option("--modifier <modifier>", "Input modifier (repeatable)", collectMultiple, []);
  addBrowserAction(browser, "fill", "Replace an input value", "fill", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<ref>", description: "Element ref from the latest snapshot" },
    { name: "<value>", description: "Value to fill" },
  ]);
  addBrowserAction(browser, "wait", "Wait for page text or URL", "wait", [
    { name: "<browser-id>", description: "Tab ID" },
  ])
    .option("--text <text>", "Wait for visible text")
    .option("--url <url>", "Wait for a URL match")
    .option("--timeout-ms <ms>", "Wait timeout (1-30000 ms)");
  addBrowserAction(browser, "type", "Type into a page element or focused control", "type", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<text>", description: "Text to type" },
  ]).option("--ref <ref>", "Element ref from the latest snapshot");
  addBrowserAction(browser, "keypress", "Send a key to the page", "keypress", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<key>", description: "Key name" },
  ]).option("--ref <ref>", "Element ref from the latest snapshot");
  addBrowserAction(browser, "navigate", "Navigate a tab to an HTTP(S) URL", "navigate", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<url>", description: "URL to open" },
  ]);
  addBrowserAction(browser, "back", "Go back in tab history", "back", [
    { name: "<browser-id>", description: "Tab ID" },
  ]);
  addBrowserAction(browser, "forward", "Go forward in tab history", "forward", [
    { name: "<browser-id>", description: "Tab ID" },
  ]);
  addBrowserAction(browser, "reload", "Reload a browser tab", "reload", [
    { name: "<browser-id>", description: "Tab ID" },
  ]);
  addBrowserAction(
    browser,
    "screenshot",
    "Save a PNG or send it to a workspace chat",
    "screenshot",
    [{ name: "<browser-id>", description: "Tab ID" }],
  )
    .option("--output <path>", "Local path for the PNG artifact")
    .option("--attach-to <agent>", "Send the PNG to this chat in the tab's workspace")
    .option("--ref <ref>", "Scroll to this element and capture only its visible part")
    .option("--full-page", "Capture the full page");
  addBrowserAction(
    browser,
    "comment",
    "Send feedback about a page element to a workspace chat",
    "comment",
    [
      { name: "<browser-id>", description: "Tab ID" },
      { name: "<ref>", description: "Element ref from the latest snapshot" },
    ],
  )
    .requiredOption("--comment <text>", "Feedback to send with the selected element")
    .option("--screenshot", "Attach a cropped image of the element");
  addBrowserAction(browser, "device", "Set the viewport to a browser device preset", "device", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<preset>", description: "Device preset ID, such as iphone-se or responsive" },
  ]);
  addBrowserAction(browser, "upload", "Upload files through a page file input", "upload", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<ref>", description: "File input ref from the latest snapshot" },
  ]).requiredOption("--file <path>", "File path to upload (repeatable)", collectMultiple, []);
  addBrowserAction(browser, "select", "Select an option in a page control", "select", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<ref>", description: "Select control ref from the latest snapshot" },
    { name: "<value>", description: "Option value" },
  ]);
  addBrowserAction(browser, "hover", "Hover over a page element", "hover", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<ref>", description: "Element ref from the latest snapshot" },
  ]);
  addBrowserAction(browser, "drag", "Drag one element onto another", "drag", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<source-ref>", description: "Source element ref" },
    { name: "<target-ref>", description: "Target element ref" },
  ]);
  addBrowserAction(browser, "logs", "Read console and network logs", "logs", [
    { name: "<browser-id>", description: "Tab ID" },
  ]).option("--max-entries <n>", "Maximum entries (1-200; default 50)");
  addBrowserAction(browser, "evaluate", "Evaluate a JavaScript function in a tab", "evaluate", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<function>", description: "JavaScript function source" },
  ]).option("--ref <ref>", "Pass the referenced element to the function");
  addBrowserAction(browser, "scroll", "Scroll the page in CSS pixels", "scroll", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<delta-x>", description: "Horizontal CSS pixel delta" },
    { name: "<delta-y>", description: "Vertical CSS pixel delta" },
  ]).option("--ref <ref>", "Scroll relative to an element");
  addBrowserAction(browser, "resize", "Resize a tab viewport", "resize", [
    { name: "<browser-id>", description: "Tab ID" },
    { name: "<width>", description: "Viewport width in pixels" },
    { name: "<height>", description: "Viewport height in pixels" },
  ]);
  addBrowserAction(
    browser,
    "route",
    "Choose the network route of a remote workspace tab",
    "route",
    [
      { name: "<browser-id>", description: "Tab ID" },
      { name: "<local-or-host>", description: "Local needs approval in the owning desktop window" },
    ],
  );
  addBrowserAction(
    browser,
    "retry-proxy",
    "Retry a failed, unshared browser proxy",
    "retry_proxy",
    [{ name: "<browser-id>", description: "Tab ID" }],
  );
  addBrowserAction(browser, "close-tab", "Close a browser tab", "close_tab", [
    { name: "<browser-id>", description: "Tab ID" },
  ]);

  return browser;
}

function addBrowserAction(
  browser: Command,
  name: string,
  description: string,
  operation: BrowserOperation,
  args: Array<{ name: string; description: string }>,
): Command {
  let command = browser.command(name).description(description);
  for (const argument of args) command = command.argument(argument.name, argument.description);
  command
    .option(
      "--agent <id>",
      "Agent (ID, prefix, or full session ID) that scopes browser actions and receives element comments",
    )
    .option("--workspace <id>", "Workspace that scopes browser actions");
  addJsonAndDaemonHostOptions(command);
  command.action(withOutput(createBrowserAction(operation)));
  return command;
}

function createBrowserAction(
  operation: BrowserOperation,
): (...args: [...string[], CommandOptions, Command]) => Promise<SingleResult<BrowserOutput>> {
  return async (...actionArgs: [...string[], CommandOptions, Command]) => {
    const command = actionArgs[actionArgs.length - 1];
    if (!(command instanceof Command)) throw new Error("Browser command context is unavailable");
    const options = BrowserCommandOptionsSchema.parse(actionArgs[actionArgs.length - 2]);
    const positionalArgs = z
      .array(z.string().optional())
      .parse(actionArgs.slice(0, -2))
      .filter((argument): argument is string => argument !== undefined);
    const parsedCommand = buildBrowserCommand(operation, positionalArgs, options);
    const target = readBrowserActionTarget(operation, options, positionalArgs);
    const outputPath = target.output ? await validateScreenshotOutput(options) : undefined;
    const client = await connectToDaemon({ target: getDaemonTarget(options) });
    const abortController = new AbortController();
    const abort = () => abortController.abort(new Error("Browser command interrupted."));
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    try {
      assertBrowserCommandSupport(client, operation);
      if (
        target.feedback &&
        client.getLastServerInfoMessage()?.features?.workspaceBoundAgentMessages !== true
      ) {
        throw {
          code: "UNSUPPORTED_FEATURE",
          message: "Update the daemon before sending browser feedback to a chat.",
        } satisfies CommandError;
      }
      const scope = await resolveBrowserActionScope(client, target);
      const { agentId, workspaceId, callerAgentId, recipient } = scope;
      const execute: ExecuteBrowserCommand = async (tabCommand) => {
        const { result, context, ...rest } = await client.executeBrowserCommand(
          {
            command: tabCommand,
            ...(agentId ? { agentId } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(target.browserHostId ? { browserHostId: target.browserHostId } : {}),
          },
          { signal: abortController.signal },
        );
        if (!result.ok) throw formatBrowserCommandError(result);
        return { ...rest, result, context };
      };
      const { response, elementImage } = await executeWithElementImage(
        execute,
        parsedCommand,
        target.elementRef,
      );

      abortController.signal.throwIfAborted();
      const result =
        target.feedback && recipient
          ? await sendBrowserFeedback({
              client,
              recipient,
              callerAgentId,
              response,
              result: response.result.result,
              elementImage,
              feedback: target.feedback,
              signal: abortController.signal,
            })
          : await prepareBrowserResult(response.result.result, outputPath);
      const data = BrowserResultSchema.parse({
        ok: true,
        result,
        ...(response.result.dialogs ? { dialogs: response.result.dialogs } : {}),
        context: response.context,
      });
      return { type: "single", data, schema: BrowserOutputSchema };
    } finally {
      process.removeListener("SIGINT", abort);
      process.removeListener("SIGTERM", abort);
      await client.close().catch(() => undefined);
    }
  };
}

type BrowserCommandSuccess = Omit<BrowserCommandExecuteResponse["payload"], "result"> & {
  result: Extract<BrowserCommandExecuteResponse["payload"]["result"], { ok: true }>;
};
type ExecuteBrowserCommand = (command: BrowserAutomationCommand) => Promise<BrowserCommandSuccess>;

const ElementMeasurementSchema = z.object({
  measurement: z.object({
    boundingRect: BrowserElementDescriptionSchema.shape.boundingRect,
    viewport: z.object({ width: z.number().positive(), height: z.number().positive() }),
  }),
});

const SCROLL_TO_ELEMENT = `element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });`;
// Exact, unlike the rounded rectangle in an element description.
const MEASURE_ELEMENT =
  "(({ x, y, width, height }) => ({ boundingRect: { x, y, width, height }, viewport: { width: window.innerWidth, height: window.innerHeight } }))(element.getBoundingClientRect())";

/** Runs the command. With an element ref, a screenshot is cropped to that element. */
async function executeWithElementImage(
  execute: ExecuteBrowserCommand,
  command: BrowserAutomationCommand,
  ref: string | undefined,
): Promise<{ response: BrowserCommandSuccess; elementImage?: ElementImage }> {
  if (ref === undefined) return { response: await execute(command) };
  if (command.command === "evaluate") {
    // A comment: its element description carries the measurement.
    const response = await execute(command);
    const image = await execute(
      BrowserAutomationCommandSchema.parse({
        command: "screenshot",
        args: { browserId: command.args.browserId },
      }),
    );
    assertSameWorkspace(response, image);
    return { response, elementImage: cropToElement(image, response) };
  }
  if (command.command !== "screenshot") return { response: await execute(command) };
  const measured = await execute(
    BrowserAutomationCommandSchema.parse({
      command: "evaluate",
      args: {
        browserId: command.args.browserId,
        ref,
        function: `function (element) { ${SCROLL_TO_ELEMENT} return { measurement: ${MEASURE_ELEMENT} }; }`,
      },
    }),
  );
  const response = await execute(command);
  assertSameWorkspace(response, measured);
  const image = cropToElement(response, measured);
  const result = { ...response.result, result: { ...response.result.result, ...image } };
  return { response: { ...response, result: result as BrowserCommandSuccess["result"] } };
}

function assertSameWorkspace(first: BrowserCommandSuccess, second: BrowserCommandSuccess): void {
  if (first.context.workspaceId !== second.context.workspaceId)
    throw invalidBrowserCommand("The browser tab changed workspace while capturing the element.");
}

interface ElementImage {
  dataBase64: string;
  width: number;
  height: number;
}

function cropToElement(
  image: BrowserCommandSuccess,
  measured: BrowserCommandSuccess,
): ElementImage {
  const shot = BrowserAutomationResultSchema.parse(image.result.result);
  const evaluation = BrowserAutomationResultSchema.parse(measured.result.result);
  if (shot.command !== "screenshot" || evaluation.command !== "evaluate" || evaluation.truncated)
    throw invalidBrowserCommand("The browser did not return an element image.");
  const { boundingRect, viewport } = ElementMeasurementSchema.parse(
    JSON.parse(evaluation.resultJson),
  ).measurement;
  const scaleX = shot.width / viewport.width;
  const scaleY = shot.height / viewport.height;
  const clamp = (value: number, limit: number) => Math.min(Math.max(value, 0), limit);
  const x = clamp(Math.floor(boundingRect.x * scaleX), shot.width);
  const y = clamp(Math.floor(boundingRect.y * scaleY), shot.height);
  const width = clamp(Math.ceil((boundingRect.x + boundingRect.width) * scaleX), shot.width) - x;
  const height = clamp(Math.ceil((boundingRect.y + boundingRect.height) * scaleY), shot.height) - y;
  if (width <= 0 || height <= 0)
    throw invalidBrowserCommand("The element has no visible area to capture.");
  const png = cropPng(Buffer.from(shot.dataBase64, "base64"), { x, y, width, height });
  return { dataBase64: png.toString("base64"), width, height };
}

type BrowserFeedback = { kind: "screenshot" } | { kind: "comment"; comment: string; ref: string };

function readBrowserActionTarget(
  operation: BrowserOperation,
  options: Record<string, unknown>,
  positionalArgs: string[],
): {
  workspaceId?: string | undefined;
  browserHostId?: string | undefined;
  agent?: string | undefined;
  output?: string | undefined;
  feedback?: BrowserFeedback;
  /** Crop the image to this element. */
  elementRef?: string | undefined;
} {
  const requestedAgent = readNonemptyBrowserOption(options, "agent");
  const workspaceId = readNonemptyBrowserOption(options, "workspace");
  const browserHostId = readBrowserHostId(options);
  const scope = { workspaceId, browserHostId };
  if (operation === "comment") {
    const comment = readNonemptyBrowserOption(options, "comment");
    const ref = positionalArgs[1];
    if (!requestedAgent || !comment || !ref) {
      throw invalidBrowserCommand("Comments require an element ref, --agent and --comment.");
    }
    const feedback: BrowserFeedback = { kind: "comment", comment, ref };
    return {
      ...scope,
      agent: requestedAgent,
      feedback,
      elementRef: options.screenshot === true ? ref : undefined,
    };
  }
  if (operation === "screenshot") {
    const elementRef = readNonemptyBrowserOption(options, "ref");
    if (elementRef && options.fullPage === true)
      throw invalidBrowserCommand("Choose either --ref or --full-page.");
    const attachmentTarget = readNonemptyBrowserOption(options, "attachTo", "attach-to");
    const output = readNonemptyBrowserOption(options, "output");
    if (Boolean(attachmentTarget) === Boolean(output)) {
      throw invalidBrowserCommand("Choose exactly one of --output or --attach-to.");
    }
    if (attachmentTarget) {
      if (requestedAgent) {
        throw invalidBrowserCommand("--attach-to already selects the agent for the screenshot.");
      }
      const feedback: BrowserFeedback = { kind: "screenshot" };
      return { ...scope, agent: attachmentTarget, feedback, elementRef };
    }
    return { ...scope, agent: requestedAgent, output, elementRef };
  }
  return { ...scope, agent: requestedAgent };
}

type BrowserDaemonClient = Awaited<ReturnType<typeof connectToDaemon>>;

interface BrowserFeedbackRecipient {
  agentId: string;
  workspaceId: string;
}

async function resolveBrowserActionScope(
  client: BrowserDaemonClient,
  target: ReturnType<typeof readBrowserActionTarget>,
) {
  if (target.feedback) {
    const recipient = await requireBrowserFeedbackRecipient(
      client,
      target.agent,
      target.workspaceId,
    );
    return { ...recipient, recipient, callerAgentId: await resolveCallerAgentId(client) };
  }
  const agentId = target.agent
    ? await resolveAgentTarget(client, target.agent)
    : await resolveCallerAgentId(client);
  return {
    agentId,
    workspaceId: target.workspaceId,
    callerAgentId: undefined,
    recipient: undefined,
  };
}

async function requireBrowserFeedbackRecipient(
  client: BrowserDaemonClient,
  agent: string | undefined,
  workspaceId: string | undefined,
): Promise<BrowserFeedbackRecipient> {
  if (!agent)
    throw invalidBrowserCommand("Choose the chat that should receive the browser feedback.");
  const recipient = (await client.fetchAgent({ agentId: agent }))?.agent;
  if (!recipient) {
    throw {
      code: "AGENT_NOT_FOUND",
      message: `No agent found matching: ${agent}`,
    } satisfies CommandError;
  }
  if (
    !recipient.workspaceId ||
    (workspaceId !== undefined && workspaceId !== recipient.workspaceId)
  ) {
    throw invalidBrowserCommand(
      "The target chat and browser tab must belong to the same workspace.",
    );
  }
  if (recipient.archivedAt) {
    throw invalidBrowserCommand("Choose an active chat to receive the browser feedback.");
  }
  return { agentId: recipient.id, workspaceId: recipient.workspaceId };
}

function readNonemptyBrowserOption(
  options: Record<string, unknown>,
  key: string,
  flag = key,
): string | undefined {
  const value = getOptionString(options, key)?.trim();
  if (value === "") throw invalidBrowserCommand(`--${flag} cannot be empty.`);
  return value;
}

function assertBrowserCommandSupport(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  operation: BrowserOperation,
): void {
  const features = client.getLastServerInfoMessage()?.features;
  // COMPAT(browserCommandCli): added in v0.11.2, remove gate after 2027-04-10 once daemon floor >= v0.11.2.
  if (features?.browserCommandCli !== true) {
    throw {
      code: "UNSUPPORTED_FEATURE",
      message: "The connected daemon does not support browser commands.",
      details: "Update the daemon before using browser commands.",
    } satisfies CommandError;
  }
  // COMPAT(browserDevicePresets): added in v0.45.1, remove after 2027-06-17 once daemon floor >= v0.45.1.
  // COMPAT(browserRoutingCli): added in v0.45.1, remove after 2027-06-17 once daemon floor >= v0.45.1.
  if (
    (operation === "route" || operation === "retry_proxy") &&
    features.browserRoutingCli !== true
  ) {
    throw {
      code: "UNSUPPORTED_FEATURE",
      message: "Update the daemon before using CLI browser routing.",
    } satisfies CommandError;
  }
  if (operation === "device" && features.browserDevicePresets !== true) {
    throw {
      code: "UNSUPPORTED_FEATURE",
      message: "Update the daemon before using browser device presets.",
    } satisfies CommandError;
  }
}

function readBrowserHostId(options: Record<string, unknown>): string | undefined {
  const hostId = getOptionString(options, "browserHost")?.trim();
  if (hostId === undefined || BrowserHostIdSchema.safeParse(hostId).success) return hostId;
  throw invalidBrowserCommand("--browser-host must be a browser host ID from list-tabs.");
}

function formatBrowserCommandError(
  result: Extract<BrowserCommandExecuteResponse["payload"]["result"], { ok: false }>,
): CommandError {
  const { code, message, retryable, browserHosts } = result.error;
  const candidates = browserHosts?.map(({ label, browserHostId }) => `${label} (${browserHostId})`);
  const retryHint = retryable ? "The operation may be retried." : undefined;
  return { code, message, details: candidates?.join("\n") || retryHint };
}

// Each command has an explicit positional and option mapping to the shared protocol schema.
// eslint-disable-next-line complexity
function buildBrowserCommand(
  operation: BrowserOperation,
  positionals: string[],
  options: Record<string, unknown>,
): BrowserAutomationCommand {
  const positional = (index: number, label: string): string => {
    const value = positionals[index];
    if (value === undefined) throw invalidBrowserCommand(`${label} is required.`);
    return value;
  };
  const args: Record<string, unknown> = {};
  switch (operation) {
    case "list_tabs":
      break;
    case "new_tab": {
      const url = positionals[0];
      if (url !== undefined) args.url = normalizedUrl(url);
      break;
    }
    case "snapshot":
    case "back":
    case "forward":
    case "reload":
    case "close_tab":
    case "retry_proxy":
      args.browserId = positional(0, "<browser-id>");
      break;
    case "click":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        ref: positional(1, "<ref>"),
        button: getOptionString(options, "button") ?? "left",
        doubleClick: getOptionBoolean(options, "doubleClick"),
        modifiers: getOptionStringArray(options, "modifier"),
      });
      break;
    case "fill":
    case "select":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        ref: positional(1, "<ref>"),
        value: positional(2, "<value>"),
      });
      break;
    case "wait":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        text: getOptionString(options, "text"),
        url: getOptionString(options, "url"),
        timeoutMs: getOptionNumber(options, "timeoutMs"),
      });
      break;
    case "type":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        text: positional(1, "<text>"),
        ref: getOptionString(options, "ref"),
      });
      break;
    case "keypress":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        key: positional(1, "<key>"),
        ref: getOptionString(options, "ref"),
      });
      break;
    case "navigate":
      args.browserId = positional(0, "<browser-id>");
      args.url = normalizedUrl(positional(1, "<url>"));
      break;
    case "screenshot":
      args.browserId = positional(0, "<browser-id>");
      args.fullPage = getOptionBoolean(options, "fullPage");
      break;
    case "upload":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        ref: positional(1, "<ref>"),
        filePaths: getOptionStringArray(options, "file"),
      });
      break;
    case "hover":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        ref: positional(1, "<ref>"),
      });
      break;
    case "drag":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        sourceRef: positional(1, "<source-ref>"),
        targetRef: positional(2, "<target-ref>"),
      });
      break;
    case "logs":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        maxEntries: getOptionNumber(options, "maxEntries"),
      });
      break;
    case "comment":
      return buildBrowserCommand(
        "evaluate",
        [
          positional(0, "<browser-id>"),
          options.screenshot === true
            ? `function (element) { ${BROWSER_ELEMENT_DESCRIPTION_SCRIPT}; ${SCROLL_TO_ELEMENT} return Object.assign(describeBrowserElement(element), { measurement: ${MEASURE_ELEMENT} }); }`
            : `function (element) { ${BROWSER_ELEMENT_DESCRIPTION_SCRIPT}; return describeBrowserElement(element); }`,
        ],
        { ref: positional(1, "<ref>") },
      );
    case "route":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        mode: positional(1, "<local-or-host>"),
      });
      break;
    case "device":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        preset: positional(1, "<preset>"),
      });
      break;
    case "evaluate":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        function: positional(1, "<function>"),
        ref: getOptionString(options, "ref"),
      });
      break;
    case "scroll":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        deltaX: Number(positional(1, "<delta-x>")),
        deltaY: Number(positional(2, "<delta-y>")),
        ref: getOptionString(options, "ref"),
      });
      break;
    case "resize":
      Object.assign(args, {
        browserId: positional(0, "<browser-id>"),
        width: Number(positional(1, "<width>")),
        height: Number(positional(2, "<height>")),
      });
      break;
  }
  try {
    return BrowserAutomationCommandSchema.parse({ command: operation, args });
  } catch (error) {
    throw invalidBrowserCommand(error instanceof Error ? error.message : String(error));
  }
}

function normalizedUrl(value: string): string {
  const normalized = normalizeBrowserHttpUrlInput(value);
  if (!normalized) throw invalidBrowserCommand("URL must use http/https only.");
  return normalized;
}

async function validateScreenshotOutput(options: Record<string, unknown>): Promise<string> {
  const requested = getOptionString(options, "output")?.trim();
  if (!requested) throw invalidBrowserCommand("Screenshot commands require --output <path>.");
  const outputPath = resolve(requested);
  const parentStats = await stat(dirname(outputPath)).catch(() => null);
  if (!parentStats?.isDirectory()) {
    throw invalidBrowserCommand("The screenshot output directory must already exist.");
  }
  const targetStats = await stat(outputPath).catch(() => null);
  if (targetStats?.isDirectory())
    throw invalidBrowserCommand("The screenshot output path is a directory.");
  await access(dirname(outputPath));
  return outputPath;
}

async function prepareBrowserResult(
  input: unknown,
  outputPath: string | undefined,
): Promise<BrowserOutput> {
  const result = BrowserAutomationResultSchema.parse(input);
  if (result.command !== "screenshot") return result;
  if (!outputPath || typeof result.dataBase64 !== "string") {
    throw invalidBrowserCommand("The browser screenshot response did not contain image data.");
  }
  const { dataBase64, ...metadata } = result;
  await writeFile(outputPath, Buffer.from(dataBase64, "base64"));
  return BrowserResultSchema.parse({ ...metadata, outputPath });
}

async function sendBrowserFeedback(input: {
  client: BrowserDaemonClient;
  recipient: BrowserFeedbackRecipient;
  callerAgentId: string | undefined;
  response: BrowserCommandSuccess;
  result: unknown;
  elementImage: ElementImage | undefined;
  feedback: BrowserFeedback;
  signal: AbortSignal;
}): Promise<BrowserOutput> {
  const { client, recipient, callerAgentId, response, feedback, signal } = input;
  const { agentId, workspaceId } = recipient;
  if (response.context.agentId !== agentId || response.context.workspaceId !== workspaceId) {
    throw invalidBrowserCommand(
      "The target chat and browser tab must belong to the same workspace.",
    );
  }
  const currentRecipient = await requireBrowserFeedbackRecipient(client, agentId, workspaceId);
  if (currentRecipient.agentId !== agentId) {
    throw invalidBrowserCommand("The target chat changed while capturing browser feedback.");
  }
  signal.throwIfAborted();
  const result = BrowserAutomationResultSchema.parse(input.result);
  const options = {
    sourceAgentId: callerAgentId,
    expectedWorkspaceId: workspaceId,
    ...(client.getLastServerInfoMessage()?.features?.agentOrchestrationParity
      ? { notifyOnFinish: false }
      : {}),
  };
  if (result.command === "screenshot" && feedback.kind === "screenshot") {
    const { dataBase64, ...metadata } = result;
    const delivery = await client.sendAgentMessage(agentId, "", {
      ...options,
      images: [{ data: dataBase64, mimeType: result.mimeType }],
    });
    return { ...metadata, ...delivery };
  }
  if (result.command !== "evaluate" || result.truncated || feedback.kind !== "comment") {
    throw invalidBrowserCommand("The browser did not return a complete element description.");
  }
  const element = BrowserElementDescriptionSchema.parse(JSON.parse(result.resultJson));
  const delivery = await client.sendAgentMessage(agentId, "", {
    ...options,
    attachments: [
      {
        type: "text",
        mimeType: "text/plain",
        title: `Browser element · ${element.tag}`,
        text: formatBrowserElementFeedback(element, feedback.comment),
      },
    ],
    ...(input.elementImage
      ? {
          images: [
            {
              data: input.elementImage.dataBase64,
              mimeType: "image/png",
            },
          ],
        }
      : {}),
  });
  return { command: "comment", browserId: result.browserId, ref: feedback.ref, ...delivery };
}

function summarizeBrowserOutput(result: BrowserOutput): string {
  if (Array.isArray(result.tabs)) return `${result.tabs.length} open tabs`;
  return String(result.url ?? result.ref ?? result.command ?? "completed");
}

function getOptionString(options: Record<string, unknown>, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

function getOptionStringArray(options: Record<string, unknown>, key: string): string[] {
  const value = options[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw invalidBrowserCommand(`--${key} must be supplied as a string value.`);
  }
  return value;
}

function getOptionNumber(options: Record<string, unknown>, key: string): number | undefined {
  const value = getOptionString(options, key);
  return value === undefined ? undefined : Number(value);
}

function getOptionBoolean(options: Record<string, unknown>, key: string): boolean {
  return options[key] === true;
}

function getDaemonTarget(options: Record<string, unknown>): DaemonTarget {
  return DaemonTargetSchema.parse(options.daemonTarget);
}

function invalidBrowserCommand(message: string): CommandError {
  return { code: "INVALID_BROWSER_COMMAND", message };
}
