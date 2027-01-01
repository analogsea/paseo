import { describe, expect, it } from "vitest";
import type { AgentOptionControl } from "@getpaseo/protocol/agent-types";
import { isControlActive } from "./option-controls";
import {
  draftControlsRequest,
  openDraftOptions,
  ownDraftOptions,
  viewDraftOptions,
} from "./draft-options-model";

const SPEED: AgentOptionControl = {
  type: "select",
  key: "service_tier",
  label: "Speed",
  defaultValue: "default",
  choices: [
    { value: "default", label: "Standard" },
    { value: "priority", label: "Fast" },
  ],
};
const WEB_SEARCH: AgentOptionControl = { type: "toggle", key: "web_search", label: "Web search" };

function answer(
  provider: string,
  requestKey: string,
  options: Record<string, unknown>,
  controls = [SPEED, WEB_SEARCH],
) {
  return { provider, requestKey, controls, options };
}

describe("draft options model", () => {
  it("retains an Ultracode option only after the current host advertises it", () => {
    const model = openDraftOptions({ provider: "claude" });
    const legacy = { provider: "claude", cwd: "/repo", thinkingOptionId: "ultracode" };
    model.applyResolved(answer("claude", "old-host", {}, []));
    expect(model.retainResolvedOption("ultracode", "old-host")).toBeUndefined();
    expect(draftControlsRequest(model.getState(), legacy)).toEqual(legacy);

    model.applyResolved(
      answer("claude", "new-host", { ultracode: true }, [
        { type: "toggle", key: "ultracode", label: "Ultracode" },
      ]),
    );
    expect(model.retainResolvedOption("ultracode", "old-host")).toBeUndefined();
    expect(model.retainResolvedOption("ultracode", "new-host")).toEqual({ ultracode: true });
    expect(
      draftControlsRequest(model.getState(), { ...legacy, thinkingOptionId: "high" }),
    ).toMatchObject({ thinkingOptionId: "high", providerOptions: { ultracode: true } });
  });

  it("draws a legacy Fast profile as the Fast tier the daemon resolved", () => {
    const model = openDraftOptions({ provider: "codex", seed: { service_tier: "fast" } });
    model.applyResolved(answer("codex", "k1", { service_tier: "priority" }));

    const view = viewDraftOptions(model.getState(), { provider: "codex", requestKey: "k1" });

    expect(view?.options).toEqual({ service_tier: "priority" });
    expect(view && isControlActive(SPEED, view.options)).toBe(true);
    // The daemon still gets the stored value to resolve, and so does create.
    expect(ownDraftOptions(model.getState())).toEqual({ service_tier: "fast" });
  });

  it("applying a profile from another provider keeps its options through the provider change", () => {
    const model = openDraftOptions({ provider: "claude" });
    model.applyResolved(answer("claude", "k1", {}));

    model.applyProfile({
      provider: "codex",
      options: { sandbox_mode: "read-only", service_tier: "fast" },
    });
    // The form follows the profile to its provider.
    model.observeProvider("codex");

    expect(ownDraftOptions(model.getState())).toEqual({
      sandbox_mode: "read-only",
      service_tier: "fast",
    });
    expect(model.getState().resolved).toBeNull();
  });

  it("choosing another provider by hand starts the options over", () => {
    const model = openDraftOptions({ provider: "codex", seed: { sandbox_mode: "read-only" } });
    model.setOption("web_search", true);

    model.observeProvider("claude");

    expect(ownDraftOptions(model.getState())).toBeUndefined();
    expect(model.getState().resolved).toBeNull();
  });

  it("never pairs a manually chosen provider with the previous provider's options", () => {
    const model = openDraftOptions({ provider: "claude" });
    model.applyResolved(
      answer("claude", "k1", { fast_mode: true }, [
        { type: "toggle", key: "fast_mode", label: "Fast" },
      ]),
    );
    model.setOption("fast_mode", true);
    const form = { provider: "claude", cwd: "/repo" };
    expect(draftControlsRequest(model.getState(), form)).toMatchObject({
      provider: "claude",
      providerOptions: { fast_mode: true },
    });

    // The form shows OpenCode on its next render; the model has not observed it yet.
    expect(draftControlsRequest(model.getState(), { ...form, provider: "opencode" })).toBeNull();

    model.observeProvider("opencode");
    const request = draftControlsRequest(model.getState(), { ...form, provider: "opencode" });
    expect(request).toEqual({ provider: "opencode", cwd: "/repo" });
  });

  it("stops sending a toggle once the model in use draws no control for it", () => {
    const FAST_MODE: AgentOptionControl = { type: "toggle", key: "fast_mode", label: "Fast" };
    const model = openDraftOptions({ provider: "claude", seed: { sandbox_mode: "read-only" } });
    model.applyResolved(answer("claude", "opus", { fast_mode: false }, [FAST_MODE]));
    model.setOption("fast_mode", true);
    expect(ownDraftOptions(model.getState())).toEqual({
      sandbox_mode: "read-only",
      fast_mode: true,
    });

    // The form moves to a model without Fast; its answer lists no such control.
    model.applyResolved(answer("claude", "haiku", {}, []));

    expect(ownDraftOptions(model.getState())).toEqual({ sandbox_mode: "read-only" });

    // Back on a model that draws the control, the toggle applies again. The daemon's answer
    // for the request without it said Fast was off; the request that carries it follows.
    model.applyResolved(answer("claude", "opus-again", { fast_mode: false }, [FAST_MODE]));
    expect(ownDraftOptions(model.getState())).toEqual({
      sandbox_mode: "read-only",
      fast_mode: true,
    });
  });

  it("always sends an option no control has drawn", () => {
    const FAST_MODE: AgentOptionControl = { type: "toggle", key: "fast_mode", label: "Fast" };
    const model = openDraftOptions({ provider: "claude" });
    model.applyResolved(answer("claude", "k1", {}, [FAST_MODE]));

    model.setOption("token_budget", 5);

    expect(ownDraftOptions(model.getState())).toEqual({ token_budget: 5 });
    model.applyResolved(answer("claude", "k2", {}, []));
    expect(ownDraftOptions(model.getState())).toEqual({ token_budget: 5 });
  });

  it("keeps a draft's seed when the first provider is chosen", () => {
    const model = openDraftOptions({ provider: null, seed: { web_search: true } });

    model.observeProvider("claude");

    expect(ownDraftOptions(model.getState())).toEqual({ web_search: true });
  });

  it("sends a remembered value to the daemon, and draws only what comes back", () => {
    const model = openDraftOptions({ provider: "codex" });
    model.setRemembered({ service_tier: "fast", retired: true });
    // Nothing is known about the provider's controls yet.
    expect(ownDraftOptions(model.getState())).toBeUndefined();

    model.applyResolved(answer("codex", "k1", { service_tier: "default" }));
    expect(ownDraftOptions(model.getState())).toEqual({ service_tier: "fast" });
    // The answer to the first request does not show the remembered value as if it applied.
    expect(
      viewDraftOptions(model.getState(), { provider: "codex", requestKey: "k2" })?.options,
    ).toEqual({ service_tier: "default" });

    model.applyResolved(answer("codex", "k2", { service_tier: "priority" }));
    expect(
      viewDraftOptions(model.getState(), { provider: "codex", requestKey: "k2" })?.options,
    ).toEqual({ service_tier: "priority" });
  });

  it("does not let a remembered value override the seed", () => {
    const model = openDraftOptions({ provider: "codex", seed: { service_tier: "default" } });
    model.applyResolved(answer("codex", "k1", { service_tier: "default" }));
    model.setRemembered({ service_tier: "fast" });

    expect(ownDraftOptions(model.getState())).toEqual({ service_tier: "default" });
  });

  it("lays a toggle over the previous answer until the new one arrives", () => {
    const model = openDraftOptions({ provider: "claude" });
    model.applyResolved(answer("claude", "k1", { web_search: false }));

    model.setOption("web_search", true);

    expect(
      viewDraftOptions(model.getState(), { provider: "claude", requestKey: "k2" })?.options,
    ).toEqual({ web_search: true });
    model.applyResolved(answer("claude", "k2", { web_search: true }));
    expect(
      viewDraftOptions(model.getState(), { provider: "claude", requestKey: "k2" })?.options,
    ).toEqual({ web_search: true });
  });

  it("draws nothing for a provider the answer is not for", () => {
    const model = openDraftOptions({ provider: "claude" });
    model.applyResolved(answer("claude", "k1", {}));

    expect(viewDraftOptions(model.getState(), { provider: "codex", requestKey: "k1" })).toBe(
      undefined,
    );
  });
});

it("hides stale Daybreak choices without clearing a draft preference", () => {
  const model = openDraftOptions({ provider: "codex" });
  const daybreak = { ...SPEED, key: "cyber_access_program" };
  model.applyResolved(answer("codex", "first", {}, [SPEED, daybreak]));
  model.setOption(daybreak.key, "daybreakBlue");
  for (const current of [{ requestKey: "next" }, { requestKey: "first", unavailable: true }]) {
    expect(viewDraftOptions(model.getState(), { provider: "codex", ...current })?.controls).toEqual(
      [SPEED],
    );
  }
  expect(ownDraftOptions(model.getState())).toMatchObject({ cyber_access_program: "daybreakBlue" });
});

it("drops incompatible Cursor values even while the previous model's controls are visible", () => {
  const provider = "cursor-sdk";
  const draft = openDraftOptions({ provider });
  const context = "cursor_model_context";
  const effort = "cursor_model_reasoning_effort";
  const model = {
    provider,
    id: "grok-5-beta",
    label: "Grok",
    metadata: {
      parameters: [
        { id: "context", values: [{ value: "256k" }, { value: "576k" }] },
        { id: "reasoning_effort", values: [{ value: "high" }, { value: "max" }] },
      ],
    },
  };
  const controls: AgentOptionControl[] = [
    { type: "select", key: context, label: "Context", choices: [{ value: "1m", label: "1M" }] },
    { type: "select", key: effort, label: "Effort", choices: [{ value: "high", label: "High" }] },
  ];
  draft.applyResolved(answer(provider, "previous", {}, controls));
  draft.setRemembered({ [context]: "1m", [effort]: "high" });
  const form = { provider, cwd: "/repo", modelId: model.id };
  expect(ownDraftOptions(draft.getState(), model)).toEqual({ [effort]: "high" });
  expect(draftControlsRequest(draft.getState(), form, model)?.providerOptions).toEqual({
    [effort]: "high",
  });
  draft.setOption(context, "1m");
  draft.setOption(effort, "xhigh");
  expect(ownDraftOptions(draft.getState(), model)).toBeUndefined();
  draft.applyResolved(
    answer(provider, "grok", { [context]: "576k" }, [
      {
        key: context,
        label: "Context",
        type: "select",
        choices: [{ value: "576k", label: "576K" }],
      },
      controls[1]!,
    ]),
  );
  expect(ownDraftOptions(draft.getState(), model)).toBeUndefined();
  draft.setOption(context, "576k");
  expect(ownDraftOptions(draft.getState(), model)).toEqual({ [context]: "576k" });
  expect(
    ownDraftOptions(draft.getState(), {
      ...model,
      id: "other",
      metadata: { parameters: [{ id: "reasoning_effort", values: [{ value: "xhigh" }] }] },
    }),
  ).toEqual({ [effort]: "xhigh" });
});

it("keeps the newest Cursor edit when two valid choices have no shared variant", () => {
  const provider = "cursor-sdk";
  const draft = openDraftOptions({ provider });
  const context = "cursor_model_context";
  const effort = "cursor_model_reasoning_effort";
  const model = {
    provider,
    id: "grok-5-beta",
    label: "Grok",
    metadata: {
      parameters: [
        { id: "context", values: [{ value: "256k" }, { value: "576k" }] },
        { id: "reasoning_effort", values: [{ value: "medium" }, { value: "max" }] },
      ],
      variants: [
        {
          params: [
            { id: "context", value: "256k" },
            { id: "reasoning_effort", value: "medium" },
          ],
        },
        {
          params: [
            { id: "context", value: "576k" },
            { id: "reasoning_effort", value: "max" },
          ],
        },
      ],
    },
  };
  draft.setOption(context, "256k");
  draft.setOption(effort, "max");
  expect(ownDraftOptions(draft.getState(), model)).toEqual({ [effort]: "max" });
  draft.setOption(context, "576k");
  expect(ownDraftOptions(draft.getState(), model)).toEqual({ [context]: "576k", [effort]: "max" });
  draft.setOption(context, "256k");
  expect(ownDraftOptions(draft.getState(), model)).toEqual({ [context]: "256k" });
});
