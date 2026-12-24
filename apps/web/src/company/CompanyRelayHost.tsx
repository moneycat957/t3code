import { useEffect } from "react";

import { DialogWindow } from "../components/DialogWindow";
import { RelayInboxDialog } from "./RelayInboxDialog";
import { RelaySendDialog } from "./RelaySendDialog";
import { watchRelayStatus } from "./relayApi";
import { useRelayStore } from "./relayStore";

/** Both relay dialogs, mounted once at the root. */
export function CompanyRelayHost() {
  const sending = useRelayStore((state) => state.sending);
  const inboxOpen = useRelayStore((state) => state.inboxOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the company server while the app is open
  useEffect(() => watchRelayStatus(), []);
  return (
    <>
      {sending === null ? null : (
        <DialogWindow
          key={sending.join()}
          onWindowClosed={() => useRelayStore.setState({ sending: null })}
        >
          <RelaySendDialog threadIds={sending} />
        </DialogWindow>
      )}
      {inboxOpen ? (
        <DialogWindow onWindowClosed={() => useRelayStore.setState({ inboxOpen: false })}>
          <RelayInboxDialog />
        </DialogWindow>
      ) : null}
    </>
  );
}
