/**
 * Company fork: conversation relay ("对话接力") in the app. Talks to this machine's own T3 Code
 * server (apps/server/src/company/CompanyRelay.ts), which packs, encrypts and uploads.
 *
 * Only this fork's users see these texts, so they are plain Chinese instead of catalog messages.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useRelayStore } from "./relayStore";

const JOB_POLL_MS = 700;
const STATUS_POLL_MS = 5 * 60_000;

export interface RelayPreview {
  readonly receivers: ReadonlyArray<{ readonly name: string; readonly deviceName: string }>;
  readonly threads: ReadonlyArray<{
    readonly title: string;
    readonly running: boolean;
    readonly messages: number;
    readonly operations: number;
    readonly attachments: number;
    readonly notes: ReadonlyArray<string>;
  }>;
  readonly folders: ReadonlyArray<{
    readonly title: string;
    readonly path: string;
    readonly files: number;
    readonly bytes: number;
    readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
    readonly missing: string | null;
  }>;
}
export interface RelayInbox {
  readonly fingerprint: string;
  readonly packages: ReadonlyArray<{
    readonly id: string;
    readonly sender: string;
    readonly senderDevice: string;
    readonly createdAt: string;
    readonly expiresAt: number;
    readonly sizeBytes: number;
    readonly restoredAt: string | null;
    /** Null when it was sealed for a key this machine no longer has. */
    readonly header: {
      readonly note: string;
      readonly folders: ReadonlyArray<{
        readonly title: string;
        readonly fileCount: number;
        readonly missing: string | null;
      }>;
      readonly threads: ReadonlyArray<{ readonly title: string; readonly messages: number }>;
    } | null;
  }>;
}
export interface RelayJob {
  readonly state: "running" | "done" | "failed";
  readonly step: string;
  readonly progress: number | null;
  readonly error: string | null;
  readonly result: unknown;
}
export interface RestoreResult {
  readonly threads: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly title: string;
  }>;
  readonly folders: ReadonlyArray<string>;
}

export async function relayRequest<T>(path: string, body?: object): Promise<T> {
  const token = await readDesktopPrimaryBearerToken();
  const response = await fetch(resolvePrimaryEnvironmentHttpUrl(`/api/company/relay${path}`), {
    method: body === undefined ? "GET" : "POST",
    // A browser on this machine's own address signs in with its cookie instead.
    credentials: token === null ? "include" : "omit",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json().catch(() => null);
  if (response.ok) return data as T;
  const message = (data as { readonly message?: unknown } | null)?.message;
  throw new Error(typeof message === "string" ? message : `请求失败（${response.status}）`);
}

/** Runs a job to its end, reporting each step. Resolves with the finished job. */
export async function runRelayJob(
  path: string,
  body: object,
  onUpdate: (job: RelayJob, jobId: string) => void,
): Promise<RelayJob> {
  const { jobId } = await relayRequest<{ readonly jobId: string }>(path, body);
  for (;;) {
    const job = await relayRequest<RelayJob>("/job", { jobId });
    onUpdate(job, jobId);
    if (job.state !== "running") return job;
    await new Promise((resolve) => window.setTimeout(resolve, JOB_POLL_MS));
  }
}

export async function refreshRelayStatus(): Promise<void> {
  try {
    const status = await relayRequest<{ readonly receiver: boolean; readonly waiting: number }>(
      "/status",
    );
    useRelayStore.setState({ receiver: status.receiver, waiting: status.waiting });
  } catch {
    // Offline or not activated yet: keep what was known and ask again later.
  }
}

/** Keeps the menus and the inbox button current while the app is open. Returns how to stop. */
export function watchRelayStatus(): () => void {
  const stopEnvironment = appAtomRegistry.subscribe(
    primaryEnvironmentIdAtom,
    (environmentId) => useRelayStore.setState({ environmentId }),
    { immediate: true },
  );
  void refreshRelayStatus();
  const timer = window.setInterval(() => void refreshRelayStatus(), STATUS_POLL_MS);
  return () => {
    stopEnvironment();
    window.clearInterval(timer);
  };
}

export function formatRelaySize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
