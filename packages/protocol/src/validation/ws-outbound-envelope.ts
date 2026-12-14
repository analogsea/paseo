import { z } from "zod";
import {
  AgentSnapshotPayloadSchema,
  CompactProviderSnapshotEntrySchema,
  ProviderSnapshotEntrySchema,
  ProjectCheckoutLiteGitNonPaseoPayloadSchema,
  ProjectCheckoutLiteGitPaseoPayloadSchema,
  ProjectCheckoutLiteNotGitPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WorkspaceDescriptorPayloadSchema,
  WSHelloRejectedMessageSchema,
  WSPongMessageSchema,
} from "../messages.js";

export const sessionOutboundMessageOptions = SessionOutboundMessageSchema.options;
export const sessionInboundMessageOptions = SessionInboundMessageSchema.options;
export const agentSnapshotPayloadSchema = AgentSnapshotPayloadSchema;

// Strict decoding strips retired fields. Keep the lean path in sync without
// filtering unknown fields on open records such as model capabilities.
const retiredProviderFields = {
  thinkingOptions: { k: "drop" },
  supportsRuntimeModeChange: { k: "drop" },
  supportsRuntimeModelChange: { k: "drop" },
  supportsRuntimeThinkingChange: { k: "drop" },
};

// Legacy transformations that cannot be inferred from schema defaults.
// Keyed by schema identity so every message referencing them automatically inherits these rules.
export const legacySchemaTransformDefaults = new Map<unknown, Record<string, unknown>>([
  [ProviderSnapshotEntrySchema, retiredProviderFields],
  [CompactProviderSnapshotEntrySchema, retiredProviderFields],
  [AgentSnapshotPayloadSchema, { lastActivityAt: { k: "drop" } }],
  [ProjectCheckoutLiteNotGitPayloadSchema, { worktreeRoot: { k: "d", v: null } }],
  [ProjectCheckoutLiteGitNonPaseoPayloadSchema, { worktreeRoot: { k: "f", from: "cwd" } }],
  [ProjectCheckoutLiteGitPaseoPayloadSchema, { worktreeRoot: { k: "f", from: "cwd" } }],
  [
    WorkspaceDescriptorPayloadSchema,
    {
      gitRuntime: { k: "o", p: { isGit: { k: "drop" } } },
      githubRuntime: { k: "o", p: { pr: { k: "drop" } } },
      statusEnteredAt: { k: "d", v: null },
      workspaceDirectory: { k: "f", from: "projectRootPath" },
    },
  ],
]);

// Retain the payload for the selected message validator after checking the tag.
const [firstSessionTag, ...otherSessionTags] = sessionOutboundMessageOptions.map((option) =>
  z.looseObject({ type: option.shape.type }),
);

// WSOutboundMessageSchema with every session message reduced to its tag. It reports the same
// envelope and discriminator issues, while each session message gets its own generated validator:
// one function for the whole protocol is large enough that V8's Maglev tier spends hundreds of MB
// and seconds compiling it.
export const WSOutboundEnvelopeSchema = z.discriminatedUnion("type", [
  WSPongMessageSchema,
  z.object({
    type: z.literal("session"),
    message: z.discriminatedUnion("type", [firstSessionTag, ...otherSessionTags]),
  }),
  WSHelloRejectedMessageSchema,
]);
