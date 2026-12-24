import { Spinner } from "../components/ui/spinner";
import type { RelayJob } from "./relayStore";

export function RelayProgress({ job }: { readonly job: RelayJob }) {
  const percent = job.progress === null ? null : Math.round(job.progress * 100);
  return (
    <div className="flex flex-col gap-1.5" role="status">
      <div className="flex items-center gap-2 text-muted-foreground text-xs">
        <Spinner size="sm" />
        {job.step}
        {percent === null ? "…" : ` ${percent}%`}
      </div>
      {percent === null ? null : (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}
