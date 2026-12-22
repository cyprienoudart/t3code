import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ServerSelfUpdateError,
  type ServerScheduledUpdate,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ScheduledUpdate from "./scheduledUpdate.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

const AT = "2026-12-01T00:00:00.000Z";
const request = { targetVersion: "1.1.0" };

const makeHarness = Effect.fn("test.makeScheduledUpdateHarness")(function* (
  options: {
    readonly mode?: "web" | "desktop";
    readonly commit?: Effect.Effect<never, ServerSelfUpdateError>;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const mode = options.mode ?? "web";
  const handoffs = yield* Queue.unbounded<"handoff">();
  // Runs between the download and the restart, where a person can still send a message.
  let duringPrepare: Effect.Effect<void> = Effect.void;
  const gate = yield* ServerRuntimeStartup.makeCommandGate;
  yield* gate.signalCommandReady;

  let events = 0;
  /** Stores a run as the projection would, then publishes the event that announces it. */
  const setRun = Effect.fnUntraced(function* (thread: string, status: "running" | "completed") {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(thread);
    const runId = RunId.make(`run-${thread}`);
    yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${thread}, 'project-1', ${thread}, 'codex', 'full-access', 'default', ${AT}, ${AT}, '{}')`;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES (${runId}, ${thread}, 1, 'codex', ${status}, ${AT}, '{}')`;
    const stored = yield* store.appendAgentEvents({
      events: [
        {
          id: EventId.make(`event-${++events}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("message-1"),
            rootNodeId: NodeId.make("node-1"),
            activeAttemptId: RunAttemptId.make("attempt-1"),
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* store.publishCommitted(stored);
  }, Effect.orDie);

  const service = yield* ScheduledUpdate.make().pipe(
    Effect.provideService(
      ServerSelfUpdate.ServerSelfUpdate,
      ServerSelfUpdate.ServerSelfUpdate.of({
        update: (
          input,
          reportProgress = () => Effect.void,
          onHandoffAccepted = () => Effect.void,
        ) =>
          Effect.gen(function* () {
            yield* reportProgress("downloading");
            yield* duringPrepare;
            yield* reportProgress("installing");
            if (mode === "desktop") {
              return { ...input, method: "desktop-app" as const, desktopUpdateToken: "token" };
            }
            yield* onHandoffAccepted();
            yield* Queue.offer(handoffs, "handoff");
            return { ...input, method: "boot-service" as const, updateId: "update-1" };
          }),
        commitDesktopUpdate: () =>
          Queue.offer(handoffs, "handoff").pipe(Effect.andThen(options.commit ?? Effect.never)),
      }),
    ),
    Effect.provideService(
      ServerRuntimeStartup.ServerRuntimeStartup,
      ServerRuntimeStartup.ServerRuntimeStartup.of({ ...gate, markHttpListening: Effect.void }),
    ),
    Effect.provideService(ServerConfig.ServerConfig, {
      ...(yield* ServerConfig.ServerConfig),
      mode,
    }),
  );
  const states = yield* Queue.unbounded<ServerScheduledUpdate | null>();
  yield* service.scheduled.pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  expect(yield* Queue.take(states)).toBeNull();
  return {
    service,
    states,
    handoffs,
    setRun,
    sendMessage: gate.enqueueCommand(Effect.void),
    onPrepare: (effect: Effect.Effect<void>) => {
      duringPrepare = effect;
    },
  };
});

const layer = Layer.mergeAll(
  OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-scheduled-update-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);
const whenIdle = { ...request, waitForWork: true };

it.effect("restarts by itself once the running turn ends, and starts no turn meanwhile", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, sendMessage } = yield* makeHarness();
    yield* setRun("thread-1", "running");
    expect((yield* service.update(whenIdle)).scheduled).toBe(true);
    expect(yield* Queue.take(states)).toEqual({ request, ...request, threads: 1, needsInput: 0 });
    yield* sendMessage;

    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    expect(yield* Queue.size(handoffs)).toBe(0);
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
    // This server is about to stop, so the client keeps the message for the updated one.
    const held = yield* sendMessage.pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 minute");
    expect(held.pollUnsafe()).toBeUndefined();
    // Too late to call off or ask again: the restart is under way, and keeps saying so.
    yield* service.cancel;
    expect((yield* service.update(request).pipe(Effect.flip)).reason).toBe(
      "This server is already restarting to update.",
    );
    expect(held.pollUnsafe()).toBeUndefined();
    expect(yield* Queue.size(handoffs)).toBe(0);
    // A launcher that never stops it must not leave it refusing messages.
    yield* TestClock.adjust("10 minutes");
    yield* Fiber.join(held);
    expect(yield* Queue.take(states)).toHaveProperty("failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps waiting when a turn starts right before the restart", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, sendMessage, onPrepare } = yield* makeHarness();
    yield* setRun("thread-1", "running");
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    onPrepare(setRun("thread-2", "running"));
    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* TestClock.adjust("5 seconds");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    expect(yield* Queue.size(handoffs)).toBe(0);
    yield* sendMessage;

    onPrepare(Effect.void);
    yield* setRun("thread-2", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
  }).pipe(Effect.provide(layer)),
);

it.effect("cancel drops the waiting update, and updating without waiting restarts now", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun } = yield* makeHarness();
    yield* setRun("thread-1", "running");
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    yield* service.cancel;
    expect(yield* Queue.take(states)).toBeNull();
    yield* setRun("thread-1", "completed");
    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.size(handoffs)).toBe(0);

    yield* setRun("thread-1", "running");
    yield* service.update(whenIdle);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    expect((yield* service.update(request)).updateId).toBe("update-1");
    expect(yield* Queue.take(states)).toBeNull();
    yield* Queue.take(handoffs);
  }).pipe(Effect.provide(layer)),
);

it.effect("commits a waiting desktop update itself and reports an install that fails", () =>
  Effect.gen(function* () {
    const { service, states, handoffs, setRun, sendMessage } = yield* makeHarness({
      mode: "desktop",
      commit: Effect.fail(new ServerSelfUpdateError({ reason: "The installer failed." })),
    });
    // Nothing runs, so the client that asked commits and follows the restart.
    expect((yield* service.update(whenIdle)).desktopUpdateToken).toBe("token");
    yield* setRun("thread-1", "running");
    expect((yield* service.update(whenIdle)).scheduled).toBe(true);
    expect(yield* Queue.take(states)).toMatchObject({ threads: 1 });
    expect(yield* Queue.size(handoffs)).toBe(0);
    yield* setRun("thread-1", "completed");
    expect(yield* Queue.take(states)).toMatchObject({ threads: 0 });
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(handoffs);
    expect(yield* Queue.take(states)).toMatchObject({ failure: "The installer failed." });
    yield* sendMessage;
  }).pipe(Effect.provide(layer)),
);
