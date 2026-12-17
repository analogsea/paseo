import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";

// Mock-only journeys exercise the daemon without probing real provider binaries on PATH.
export const mockOnlyProviderOverrides = Object.fromEntries(
  BUILTIN_PROVIDER_IDS.map((id) => [id, { enabled: false }]),
);
