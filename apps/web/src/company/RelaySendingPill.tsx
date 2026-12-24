import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { relaySendingLabel } from "./relayLabels";
import { openRelayOutgoing, useRelayStore } from "./relayStore";

/** In the sidebar while a relay is being sent; opens its dialog again. */
export function RelaySendingPill() {
  const sending = useRelayStore((state) => state.outgoing !== null);
  const progress = useRelayStore((state) => state.outgoing?.progress ?? null);
  if (!sending) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      className="w-full justify-start"
      onClick={openRelayOutgoing}
    >
      <Spinner size="sm" />
      {relaySendingLabel(progress)}
    </Button>
  );
}
