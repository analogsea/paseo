import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { readAdmittedUpload, saveMessageAttachment } from "../../../file-upload/index.js";
import type { UserMessageAttachment } from "@getpaseo/protocol/agent-types";
import { stageRemoteAttachments, type RemoteAttachment } from "./remote-attachments.js";
import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";

interface AppServer {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

export interface CodexRemoteLaunch {
  targetId: string;
  cwd: string;
  url: string;
  controllerCwd: string;
  paseoHome?: string;
  checkApproval(): void;
  recordThread(threadId: string): Promise<void>;
}

const StatusSchema = z.object({
  status: z.enum(["ready", "pending", "disconnected", "unknown"]),
});

const ThreadSchema = z.object({
  thread: z.object({
    environments: z.array(z.object({ environmentId: z.string(), cwd: z.string() })).length(1),
  }),
});

const connectTimeoutMs = 5_000;

/** App-server owns the exec-server connection. Paseo selects and checks it on every turn. */
export class CodexRemoteEnvironment {
  readonly selection: { environmentId: string; cwd: string }[];

  static forLaunch(binding: CodexRemoteLaunch | undefined): CodexRemoteEnvironment | undefined {
    return binding ? new CodexRemoteEnvironment(binding) : undefined;
  }

  constructor(private readonly binding: CodexRemoteLaunch) {
    this.selection = [{ environmentId: `paseo-${binding.targetId}`, cwd: binding.cwd }];
  }

  async register(client: AppServer, signal: AbortSignal): Promise<void> {
    this.binding.checkApproval();
    await this.assertNoLocal(client);
    await client.request(
      "environment/add",
      {
        environmentId: this.selection[0]!.environmentId,
        execServerUrl: this.binding.url,
        connectTimeoutMs,
      },
      connectTimeoutMs,
    );
    const deadline = performance.now() + connectTimeoutMs;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      const status = await this.readStatus(client, this.selection[0]!.environmentId);
      if (status === "ready") return;
      if (status !== "pending") break;
      await delay(75, undefined, { signal });
    }
    throw this.unavailable();
  }

  async readUpload(attachment: UploadedFileAttachment): Promise<Buffer> {
    if (!this.binding.paseoHome) throw new Error("Remote upload storage is unavailable.");
    return await readAdmittedUpload(this.binding.paseoHome, attachment);
  }

  async saveOriginal(attachment: UserMessageAttachment, bytes: Buffer) {
    if (!this.binding.paseoHome) throw new Error("Remote upload storage is unavailable.");
    await saveMessageAttachment(this.binding.paseoHome, attachment, bytes);
  }

  async stageAttachments(client: AppServer, threadId: string, files: RemoteAttachment[]) {
    await this.verifyThread(client, threadId);
    const { environmentId } = this.selection[0]!;
    const info = z
      .object({ shell: z.object({ name: z.string(), path: z.string() }) })
      .parse(await client.request("environment/info", { environmentId }, connectTimeoutMs));
    return await stageRemoteAttachments({
      url: this.binding.url,
      cwd: this.binding.cwd,
      shell: info.shell,
      files,
      checkApproval: () => this.binding.checkApproval(),
    });
  }

  async recordThread(threadId: string): Promise<void> {
    await this.binding.recordThread(threadId);
  }

  async restoreThread(client: AppServer, threadId: string): Promise<void> {
    await client.request("thread/settings/update", { threadId, environments: this.selection });
    await this.verifyThread(client, threadId);
  }

  async verifyThread(client: AppServer, threadId: string): Promise<void> {
    this.binding.checkApproval();
    await this.assertNoLocal(client);
    const result = ThreadSchema.safeParse(
      await client.request("thread/read", { threadId, includeTurns: false }),
    );
    const actual = result.success ? result.data.thread.environments[0] : undefined;
    const expected = this.selection[0]!;
    if (actual?.environmentId !== expected.environmentId || actual.cwd !== expected.cwd) {
      throw new Error(`Codex did not select the requested remote cwd on ${this.binding.targetId}.`);
    }
    if ((await this.readStatus(client, expected.environmentId)) !== "ready") {
      throw this.unavailable();
    }
  }

  private async assertNoLocal(client: AppServer): Promise<void> {
    if ((await this.readStatus(client, "local")) !== "unknown") {
      throw new Error("Codex still exposes a local environment. Check its environments.toml.");
    }
  }

  private async readStatus(client: AppServer, environmentId: string) {
    const result = StatusSchema.safeParse(
      await client.request("environment/status", { environmentId }, connectTimeoutMs),
    );
    if (!result.success) throw this.unavailable();
    return result.data.status;
  }

  private unavailable(): Error {
    return new Error(`Codex execution target ${this.binding.targetId} is unavailable.`);
  }
}
