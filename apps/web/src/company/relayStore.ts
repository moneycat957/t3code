/**
 * Company fork: what the relay windows and menus share. Apart from relayApi.ts so that the menus,
 * which load this, stay clear of the connection code.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

export interface RelayDraft {
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly includeFiles: boolean;
  readonly note: string;
}
interface RelayState {
  /** This machine's own environment, once CompanyRelayHost is mounted. */
  readonly environmentId: EnvironmentId | null;
  /** The threads the send dialog is open for. */
  readonly sending: ReadonlyArray<ThreadId> | null;
  /** The send under way on this machine. It goes on when the dialog closes. */
  readonly outgoing: {
    readonly jobId: string;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly step: string;
    readonly progress: number | null;
  } | null;
  /** What the last send was, when it did not get through, so it can be tried again as it was. */
  readonly failed: (RelayDraft & { readonly message: string }) | null;
  readonly inboxOpen: boolean;
  /** Whether the admin lets this machine receive relays, and how many wait. */
  readonly receiver: boolean;
  readonly waiting: number;
}
export const useRelayStore = create<RelayState>()(() => ({
  environmentId: null,
  sending: null,
  outgoing: null,
  failed: null,
  inboxOpen: false,
  receiver: false,
  waiting: 0,
}));

/** Relays pack files on this machine, so only its own threads can be sent. */
export const canRelayThread = (environmentId: EnvironmentId) =>
  useRelayStore.getState().environmentId === environmentId;

export const openRelaySend = (threadIds: ReadonlyArray<ThreadId>) =>
  useRelayStore.setState({ sending: threadIds });
/** Opens the dialog on the send under way, to watch or stop it. */
export const openRelayOutgoing = () =>
  useRelayStore.setState(({ outgoing }) => ({ sending: outgoing?.threadIds ?? null }));
export const sameThreads = (
  left: ReadonlyArray<ThreadId> | null | undefined,
  right: ReadonlyArray<ThreadId> | null | undefined,
) => left != null && right != null && left.join() === right.join();
export const openRelayInbox = () => useRelayStore.setState({ inboxOpen: true });
