import { useAtomValue } from "@effect/atom-react";
import { scheduledUpdateText } from "@t3tools/client-runtime/state/scheduled-update";
import type { EnvironmentId, ServerScheduledUpdate } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";

import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { canUpdateServer, useServerUpdate } from "./ServerUpdateAction";
import { Button } from "./ui/button";

interface ScheduledServerUpdateProps {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly scheduled: ServerScheduledUpdate;
}

/** What an update waits for before it restarts the server, or why the restart failed. */
export function ScheduledServerUpdateText({
  scheduled,
}: Pick<ScheduledServerUpdateProps, "scheduled">) {
  const messages = useMessages();
  const failed = scheduled.failure !== undefined;
  return (
    <span
      className={failed ? "min-w-0 break-words text-destructive" : "min-w-0"}
      {...(failed ? { role: "alert" } : {})}
    >
      {scheduledUpdateText(scheduled, messages)}
    </span>
  );
}

export function ScheduledServerUpdateActions({
  environmentId,
  serverLabel,
  scheduled,
}: ScheduledServerUpdateProps) {
  const update = useServerUpdate();
  const cancel = useAtomCommand(serverEnvironment.cancelScheduledUpdate);
  const canUpdate = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    canUpdateServer,
  );
  if (!canUpdate) return null;
  const failed = scheduled.failure !== undefined;
  return (
    <span className="flex shrink-0 gap-1">
      <Button
        size="xs"
        variant="outline"
        onClick={() =>
          void update({
            environmentId,
            serverLabel,
            selfUpdate: null,
            ...scheduled.request,
            restartNow: !failed,
          })
        }
      >
        {failed ? <T>Retry</T> : <T>Restart now</T>}
      </Button>
      <Button size="xs" variant="ghost" onClick={() => void cancel({ environmentId, input: {} })}>
        {failed ? <T>Dismiss</T> : <T>Cancel</T>}
      </Button>
    </span>
  );
}

export function ScheduledServerUpdate(props: ScheduledServerUpdateProps) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
      <ScheduledServerUpdateText scheduled={props.scheduled} />
      <ScheduledServerUpdateActions {...props} />
    </div>
  );
}
