// oxlint-disable t3code/no-untranslated-copy -- Only this fork's users see these texts, so they are plain Chinese.
/**
 * Company fork: conversation relay ("对话接力") in the app. Talks to this machine's own T3 Code
 * server (apps/server/src/company/CompanyRelay.ts), which packs, encrypts and uploads.
 *
 * Only this fork's users see these texts, so they are plain Chinese instead of catalog messages.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { sameThreads, useRelayStore, type RelayDraft } from "./relayStore";

const JOB_POLL_MS = 700;
const STATUS_POLL_MS = 5 * 60_000;
/** This machine's own server not answering for this many polls ends the watching. */
const MAX_MISSED_POLLS = 10;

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

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function followSend(jobId: string, draft: RelayDraft): Promise<void> {
  const { threadIds } = draft;
  const show = (step: string, progress: number | null) =>
    useRelayStore.setState({ outgoing: { jobId, threadIds, step, progress }, failed: null });
  show("正在准备", null);
  try {
    let missed = 0;
    let job: RelayJob;
    for (;;) {
      try {
        job = await relayRequest<RelayJob>("/job", { jobId });
        missed = 0;
      } catch (cause) {
        // fetch throws a TypeError when nothing answers; anything else is the server's own answer.
        if (!(cause instanceof TypeError) || ++missed > MAX_MISSED_POLLS) throw cause;
        await new Promise((resolve) => window.setTimeout(resolve, JOB_POLL_MS));
        continue;
      }
      if (job.state !== "running") break;
      show(job.step, job.progress);
      await new Promise((resolve) => window.setTimeout(resolve, JOB_POLL_MS));
    }
    if (job.state === "failed") throw new Error(job.error ?? "发送失败");
    const { receivers } = job.result as { readonly receivers: ReadonlyArray<string> };
    useRelayStore.setState(({ sending }) => ({
      outgoing: null,
      sending: sameThreads(sending, threadIds) ? null : sending,
    }));
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "接力已发送",
        description: `${receivers.join("、")}可以在自己的 T3 Code 里恢复并接着做。`,
      }),
    );
  } catch (cause) {
    const message = errorText(cause);
    useRelayStore.setState({ outgoing: null, failed: { ...draft, message } });
    if (sameThreads(useRelayStore.getState().sending, threadIds)) return;
    toastManager.add(
      stackedThreadToast({ type: "error", title: "接力没有发出去", description: message }),
    );
  }
}

/** Resolves once the send is under way. The store then has how far it is, and a toast how it ended. */
export async function startRelaySend(draft: RelayDraft): Promise<void> {
  const { jobId } = await relayRequest<{ readonly jobId: string }>("/send", draft);
  void followSend(jobId, draft);
}

/** Picks up a send this window did not start itself, or lost by reloading. */
async function adoptRunningSend(): Promise<void> {
  const { sending } = await relayRequest<{
    readonly sending: {
      readonly jobId: string;
      readonly threadIds: ReadonlyArray<ThreadId>;
    } | null;
  }>("/sending");
  if (sending === null || useRelayStore.getState().outgoing !== null) return;
  void followSend(sending.jobId, { threadIds: sending.threadIds, includeFiles: true, note: "" });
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
  const refresh = () => {
    void refreshRelayStatus();
    void adoptRunningSend().catch(() => undefined);
  };
  refresh();
  const timer = window.setInterval(refresh, STATUS_POLL_MS);
  return () => {
    stopEnvironment();
    window.clearInterval(timer);
  };
}

export function formatRelaySize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
