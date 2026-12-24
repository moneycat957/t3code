/**
 * Company fork: what the relay windows and menus share. Apart from relayApi.ts so that the menus,
 * which load this, stay clear of the connection code.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

interface RelayState {
  /** This machine's own environment, once CompanyRelayHost is mounted. */
  readonly environmentId: EnvironmentId | null;
  /** The threads the send dialog is open for. */
  readonly sending: ReadonlyArray<ThreadId> | null;
  readonly inboxOpen: boolean;
  /** Whether the admin lets this machine receive relays, and how many wait. */
  readonly receiver: boolean;
  readonly waiting: number;
}
export const useRelayStore = create<RelayState>()(() => ({
  environmentId: null,
  sending: null,
  inboxOpen: false,
  receiver: false,
  waiting: 0,
}));

/** Relays pack files on this machine, so only its own threads can be sent. */
export const canRelayThread = (environmentId: EnvironmentId) =>
  useRelayStore.getState().environmentId === environmentId;

export const openRelaySend = (threadIds: ReadonlyArray<ThreadId>) =>
  useRelayStore.setState({ sending: threadIds });
export const openRelayInbox = () => useRelayStore.setState({ inboxOpen: true });
