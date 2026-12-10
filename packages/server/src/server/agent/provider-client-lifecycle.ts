import type { AgentClient, AgentSession } from "./agent-sdk-types.js";

/** Keep an obsolete runtime available to work already using it, including open sessions. */
export class ProviderClientLifetime {
  private users = 0;
  private retirement?: (() => void) | "finished";

  constructor(private readonly provider: string) {}

  private acquire(): () => void {
    if (this.retirement) {
      throw new Error(`Provider '${this.provider}' configuration changed. Retry the operation.`);
    }
    this.users++;
    return () => {
      this.users--;
      this.finishRetirement();
    };
  }

  track<Args extends unknown[], Result>(
    operation: ((...args: Args) => Promise<Result>) | undefined,
  ): ((...args: Args) => Promise<Result>) | undefined {
    if (!operation) return undefined;
    return async (...args) => {
      const release = this.acquire();
      try {
        return await operation(...args);
      } finally {
        release();
      }
    };
  }

  trackSession<Args extends unknown[], Result>(
    operation: (...args: Args) => Promise<Result>,
    getSession: (result: Result) => AgentSession,
  ): (...args: Args) => Promise<Result> {
    return async (...args) => {
      const release = this.acquire();
      try {
        const result = await operation(...args);
        const session = getSession(result);
        const close = session.close.bind(session);
        let released = false;
        session.close = async () => {
          await close();
          if (released) return;
          released = true;
          release();
        };
        return result;
      } catch (error) {
        release();
        throw error;
      }
    };
  }

  retire(cleanup: () => void): void {
    this.retirement = cleanup;
    this.finishRetirement();
  }

  private finishRetirement(): void {
    const cleanup = this.retirement;
    if (this.users !== 0 || typeof cleanup !== "function") return;
    this.retirement = "finished";
    cleanup();
  }
}

export const providerClientLifetimes = new WeakMap<AgentClient, ProviderClientLifetime>();
