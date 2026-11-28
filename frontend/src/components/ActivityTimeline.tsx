import { CheckCircle2, CircleAlert, Loader2 } from "lucide-react";
import type { ReactNode } from "react";

import { summarizeSteps } from "../lib/activities";
import type { Activity } from "../lib/types";

/**
 * One-line status of what the assistants are doing in a turn.
 *
 * While the turn runs it shows the step in progress ("Checking Friday time
 * slots…"); when it's done, a plain summary ("Found matching doctors and
 * checked availability"). Individual tool calls are deliberately not listed.
 */
export function ActivityTimeline({ activities, running }: { activities: Activity[]; running: boolean }) {
  const steps = activities.filter((a) => a.name !== "transfer_to_agent");

  if (running) {
    // The most recently started step that is still in progress, else the last one.
    const current = [...steps].reverse().find((a) => a.status === "running") ?? steps[steps.length - 1];
    return (
      <StatusLine>
        <Loader2 className="size-4 shrink-0 animate-spin text-brand-600" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-ink">{current ? `${current.label}…` : "Working on it…"}</span>
      </StatusLine>
    );
  }

  const summary = summarizeSteps(steps.map((a) => a.name));
  if (!summary) return null;
  const failed = steps.some((a) => a.status === "error");
  return (
    <StatusLine>
      {failed ? (
        <CircleAlert className="size-4 shrink-0 text-amber-600" aria-hidden />
      ) : (
        <CheckCircle2 className="size-4 shrink-0 text-emerald-600" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate">
        {summary}
        {failed && <span className="text-slate-400"> · some steps didn't complete</span>}
      </span>
    </StatusLine>
  );
}

function StatusLine({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="ml-11 flex max-w-[min(100%,36rem)] items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/80 px-3 py-2 text-[0.8125rem] text-slate-600 animate-fade-in"
    >
      {children}
    </div>
  );
}
