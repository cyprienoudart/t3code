import {
  ServerSelfUpdateError,
  type ServerScheduledUpdate,
  type ServerSelfUpdateInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as KeepAwake from "../background/KeepAwake.ts";
import * as ServerConfig from "../config.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

// A parent woken by its child, or a workflow's next step, starts moments after the last turn ends.
const IDLE_SETTLE = Duration.seconds(5);
// The launcher backs up the database before it stops this server. Past this it is not going to.
const RESTART_TIMEOUT = Duration.minutes(10);

type Blockers = Effect.Success<typeof KeepAwake.restartBlockers>;
type Update = ServerSelfUpdate.ServerSelfUpdate["Service"]["update"];
type Install = {
  readonly result: Effect.Success<ReturnType<Update>>;
  readonly blockers?: Blockers;
};

export class ScheduledServerUpdate extends Context.Service<
  ScheduledServerUpdate,
  {
    /** `ServerSelfUpdate.update`, except that `waitForWork` holds the restart until it cuts nothing off. */
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: Parameters<Update>[1],
    ) => ReturnType<Update>;
    /** The update waiting to restart this server, or whose restart failed. */
    readonly scheduled: Stream.Stream<ServerScheduledUpdate | null>;
    readonly cancel: Effect.Effect<void>;
  }
>()("t3/cloud/scheduledUpdate/ScheduledServerUpdate") {}

export const make = Effect.fn("cloud.scheduled_server_update.make")(function* () {
  const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const desktop = (yield* ServerConfig.ServerConfig).mode === "desktop";
  const sql = yield* SqlClient.SqlClient;
  const serverScope = yield* Effect.scope;
  const scheduled = yield* SubscriptionRef.make<ServerScheduledUpdate | null>(null);
  const waiter = yield* FiberHandle.make();
  // One request or Cancel at a time, so neither lands between scheduling an update and waiting for it.
  const requests = yield* Semaphore.make(1);
  /** Past the last check. Only a failure gets the server back from here. */
  let restarting = false;
  const blockerChanges = yield* KeepAwake.restartBlockerChanges;
  const readBlockers = KeepAwake.restartBlockers.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(
      (cause) => new ServerSelfUpdateError({ reason: "Could not check for running work.", cause }),
    ),
  );

  const publish = (change: Partial<ServerScheduledUpdate>) =>
    SubscriptionRef.update(scheduled, (current) => current && { ...current, ...change });

  /**
   * Prepares the update, then restarts unless that would cut a thread off. New commands wait from
   * the last check until the server stops, so a message sent meanwhile starts no turn: its client
   * keeps it and sends it to the updated server.
   */
  const install = Effect.fn("ScheduledServerUpdate.install")(function* (
    input: ServerSelfUpdateInput,
    reportProgress: NonNullable<Parameters<Update>[1]>,
    attended: boolean,
  ): Effect.fn.Return<Install, ServerSelfUpdateError> {
    const { waitForWork: _, ...request } = input;
    const paused = yield* Scope.make();
    let blockers: Blockers | undefined;
    const stopIfBusy = Effect.gen(function* () {
      const current = yield* readBlockers;
      if (current.threads === 0) return;
      blockers = current;
      return yield* new ServerSelfUpdateError({ reason: "Threads are still working." });
    });
    const pauseUnlessBusy = startup.pauseCommands.pipe(
      Scope.provide(paused),
      Effect.andThen(stopIfBusy),
      Effect.andThen(
        Effect.sync(() => {
          restarting = true;
        }),
      ),
    );
    let targetVersion = request.targetVersion;
    return yield* Effect.gen(function* () {
      const result = yield* selfUpdate.update(request, (stage) =>
        Effect.andThen(
          reportProgress(stage),
          // The service hands off right after this; the desktop app waits for a commit.
          stage === "installing" && !desktop ? pauseUnlessBusy : Effect.void,
        ),
      );
      targetVersion = result.targetVersion;
      if (result.desktopUpdateToken === undefined) return { result };
      // The client that asked commits a desktop update itself, and follows it.
      if (attended) return yield* Effect.as(stopIfBusy, { result });
      yield* pauseUnlessBusy;
      return yield* selfUpdate.commitDesktopUpdate(result.desktopUpdateToken);
    }).pipe(
      Effect.catch((error) =>
        blockers === undefined
          ? Effect.fail(error)
          : Effect.succeed<Install>({
              result: {
                targetVersion,
                method: desktop ? "desktop-app" : "boot-service",
                scheduled: true,
              },
              blockers,
            }),
      ),
      Effect.onExit((exit) => {
        const resume = Effect.suspend(() => {
          restarting = false;
          return Scope.close(paused, exit);
        });
        // Only the server stopping interrupts a restart.
        return restarting && (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause))
          ? Effect.sleep(RESTART_TIMEOUT).pipe(
              Effect.andThen(resume),
              Effect.andThen(publish({ failure: "The update did not restart this server." })),
              Effect.forkIn(serverScope),
            )
          : resume;
      }),
    );
  });

  const installWhenIdle = Effect.fnUntraced(
    function* (input: ServerSelfUpdateInput) {
      while (true) {
        yield* blockerChanges.pipe(
          Stream.tap(publish),
          Stream.map(({ threads }) => threads === 0),
          Stream.changes,
          Stream.switchMap((idle) =>
            idle ? Stream.fromEffect(Effect.sleep(IDLE_SETTLE)) : Stream.empty,
          ),
          Stream.runHead,
        );
        const { blockers } = yield* install(input, () => Effect.void, false);
        if (blockers === undefined) return;
      }
    },
    Effect.catch((error) =>
      Effect.logWarning("A scheduled server update failed.", { reason: error.message }).pipe(
        Effect.andThen(
          publish({
            failure: error._tag === "ServerSelfUpdateError" ? error.reason : error.message,
          }),
        ),
      ),
    ),
  );

  const clear = Effect.suspend(() =>
    restarting
      ? Effect.void
      : FiberHandle.clear(waiter).pipe(Effect.andThen(SubscriptionRef.set(scheduled, null))),
  );

  const requestRestart: ScheduledServerUpdate["Service"]["update"] = Effect.fn(
    "ScheduledServerUpdate.requestRestart",
  )(function* (input, reportProgress = () => Effect.void) {
    if (restarting) {
      return yield* new ServerSelfUpdateError({
        reason: "This server is already restarting to update.",
      });
    }
    // Asking again replaces the update that waits; without `waitForWork` that is "restart now".
    yield* clear;
    if (input.waitForWork !== true) return yield* selfUpdate.update(input, reportProgress);
    const { result, blockers } = yield* install(input, reportProgress, true);
    if (blockers !== undefined) {
      const { waitForWork: _, ...request } = input;
      yield* SubscriptionRef.set(scheduled, {
        request,
        targetVersion: result.targetVersion,
        ...blockers,
      });
      yield* FiberHandle.run(waiter, installWhenIdle(input));
      yield* Effect.logInfo("Server update waits for running threads.", {
        targetVersion: result.targetVersion,
        ...blockers,
      });
    }
    return result;
  }, requests.withPermits(1));

  return ScheduledServerUpdate.of({
    update: Effect.fn("ScheduledServerUpdate.update")((input, reportProgress) =>
      input.stageOnly === true
        ? selfUpdate.update(input, reportProgress)
        : requestRestart(input, reportProgress),
    ),
    scheduled: SubscriptionRef.changes(scheduled).pipe(Stream.changes),
    cancel: clear.pipe(requests.withPermits(1), Effect.withSpan("ScheduledServerUpdate.cancel")),
  });
});

export const layer = Layer.effect(ScheduledServerUpdate, make());
