import {
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2ThreadShell,
  type ServerScheduledUpdate,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { type M, type Msg, mSource, msg, part, plural } from "gt-i18n";

const UNFINISHED_STATUSES: ReadonlySet<string> = new Set(
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
);

/** Whether a restart may cut this thread off. The server decides; this picks what to say first. */
export function restartMayCutThread(
  thread: Pick<OrchestrationV2ThreadShell, "status" | "pendingBackgroundTasks">,
): boolean {
  return (
    UNFINISHED_STATUSES.has(thread.status) ||
    // A pull request watch starts again with the server.
    backgroundWorkHoldsCompletion(
      (thread.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
    )
  );
}

function scheduledUpdateMessage({
  threads,
  needsInput,
}: Pick<ServerScheduledUpdate, "threads" | "needsInput">): string | Msg {
  if (threads === 0) return msg("Restarting soon");
  if (needsInput === 0) {
    return msg`${plural(
      { threads },
      {
        one: part`Restarts when ${{ threads }} thread finishes`,
        other: part`Restarts when ${{ threads }} threads finish`,
      },
    )}`;
  }
  if (needsInput === threads) {
    return msg`${plural(
      { threads },
      {
        one: part`Restarts when ${{ threads }} thread gets your input and finishes`,
        other: part`Restarts when ${{ threads }} threads get your input and finish`,
      },
    )}`;
  }
  return msg`${plural(
    { needsInput },
    {
      one: part`Restarts when ${{ threads }} threads finish. ${{ needsInput }} needs your input.`,
      other: part`Restarts when ${{ threads }} threads finish. ${{ needsInput }} need your input.`,
    },
  )}`;
}

/** What a scheduled update waits for, or why its restart failed. */
export function scheduledUpdateText(update: ServerScheduledUpdate, resolve: M = mSource): string {
  return update.failure ?? resolve(scheduledUpdateMessage(update));
}
