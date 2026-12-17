/** A guarded message can never be retried in a different chat workspace. */
export class MessageWorkspaceMismatchError extends Error {
  constructor() {
    super("The target chat is archived, missing, or no longer belongs to the selected workspace.");
  }
}

/** Daemon-only data used up to provider admission. */
export interface MessageWorkspaceBinding {
  workspaceId: string;
  beforeDispatch?: () => Promise<void>;
}
