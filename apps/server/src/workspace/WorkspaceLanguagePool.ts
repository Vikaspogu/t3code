import type {
  ProjectLanguageInput,
  ProjectLanguageResult,
  ResourceTelemetryProcess,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";

class LanguageServerError extends Schema.TaggedError<LanguageServerError>()("LanguageServerError", {
  cause: Schema.Defect(),
}) {}
const failed = (cause: unknown) => new LanguageServerError({ cause });

export class ServerKey extends Data.Class<{
  readonly root: string;
  readonly language: string;
  readonly connectionId: string | null;
}> {}

type Session = ReturnType<typeof import("./WorkspaceLanguageProtocol.ts").start>;
interface Worker {
  readonly key: ServerKey;
  readonly session: Session;
  readonly ready: Fiber.Fiber<boolean>;
  pending: number;
  lastUsed: number;
  stopping?: Promise<void>;
}

function idle(worker: Worker) {
  return worker.pending === 0 && !worker.session.hasEditor();
}

function reclaimOrder(a: Worker, b: Worker) {
  return (
    Number(!idle(a)) - Number(!idle(b)) ||
    Number(a.key.connectionId !== null) - Number(b.key.connectionId !== null) ||
    a.lastUsed - b.lastUsed
  );
}

function residentBytes(workers: Set<Worker>, processes: readonly ResourceTelemetryProcess[]) {
  const byPid = new Map(processes.map((p) => [p.identity.pid, p]));
  const stack = Array.from(workers, (w) => w.session.pid);
  let bytes = 0;
  while (stack.length > 0) {
    const pid = stack.pop();
    if (!pid) continue;
    const child = byPid.get(pid);
    if (!child) continue;
    byPid.delete(pid);
    stack.push(...child.childPids);
    bytes += child.residentBytes;
  }
  return bytes;
}

export const make = Effect.gen(function* () {
  const hostEnv = yield* HostProcess.Environment;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const host = yield* HostResources.HostResources;
  const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
  const hostCapacity = yield* Effect.cachedWithTTL(host.read, "1 minute");
  const scope = yield* Effect.scope;
  const workers = new Set<Worker>();
  const admission = yield* Semaphore.make(1);
  const active = yield* Latch.make();
  const cooldown = yield* Cache.make<ServerKey, void>({
    capacity: 64,
    timeToLive: "10 seconds",
    lookup: () => Effect.void,
  });

  // Keep a stopping parent charged against the cap even if its replacement times out.
  const stop = (worker: Worker) =>
    (worker.stopping ??= worker.session.dispose().then(() => {
      workers.delete(worker);
    }));
  yield* Effect.addFinalizer(() =>
    Effect.forEach(Array.from(workers), (worker) => Effect.promise(() => stop(worker)), {
      concurrency: 8,
      discard: true,
    }),
  );

  let waitingEditors = 0;
  let pauseAgents = false;
  let pauseEditors = false;
  const monitor = Effect.fn("WorkspaceLanguage.monitor")(function* () {
    yield* active.await;
    let processes: readonly ResourceTelemetryProcess[] = [];
    yield* Stream.runForEach(telemetry.changes, (snapshot) =>
      Effect.sync(() => {
        processes = snapshot.processes;
      }),
    ).pipe(Effect.forkScoped);
    while (workers.size > 0) {
      yield* Effect.sleep("1 second");
      const now = yield* Clock.currentTimeMillis;
      for (const worker of workers) {
        if (worker.session.isClosed() || (worker.pending === 0 && now - worker.lastUsed >= 60_000))
          void stop(worker);
      }
      const pressure = (yield* host.readPressure).memory;
      const budget = Math.min(4 * 1024 ** 3, (yield* hostCapacity).totalMemoryBytes / 4);
      const fraction = residentBytes(workers, processes) / budget;
      const severe = pressure === "severe" || fraction >= 1;
      if (pressure === "none" && fraction < 0.7) {
        pauseAgents = pauseEditors = false;
        continue;
      }
      if (pressure === "none" && fraction < 0.8) continue;
      pauseAgents = true;
      pauseEditors ||= severe;
      for (const worker of Array.from(workers).sort(reclaimOrder)) {
        if (worker.stopping) continue;
        if (idle(worker)) void stop(worker);
        else if (severe) {
          void stop(worker);
          break;
        }
      }
    }
    active.closeUnsafe();
  });
  yield* monitor().pipe(Effect.scoped, Effect.forever, Effect.forkScoped);

  const find = (key: ServerKey) =>
    Array.from(workers).find(
      (w) => !w.stopping && !w.session.isClosed() && Equal.equals(w.key, key),
    );

  const admit = Effect.fn("WorkspaceLanguage.admit")(function* (
    key: ServerKey,
    start: () => Session,
    allowed: Effect.Effect<boolean>,
  ) {
    const existing = find(key);
    if (existing) return existing;
    const agent = key.connectionId === null;
    const entries = Array.from(workers).sort(reclaimOrder);
    if (!entries.length) {
      const pressure = (yield* host.readPressure).memory;
      pauseAgents = pressure !== "none";
      pauseEditors = pressure === "severe" || (pauseEditors && pauseAgents);
    }
    const blocked = () => pauseEditors || (agent && (pauseAgents || waitingEditors > 0));
    if (blocked()) return yield* Effect.fail("busy" as const);
    const agents = entries.filter((w) => w.key.connectionId === null);
    if (entries.length >= 8 || (agent && agents.length >= 2)) {
      const victim = agent
        ? agents.find(idle)
        : entries.find((w) => idle(w) || w.key.connectionId === null);
      if (!victim) return yield* Effect.fail("busy" as const);
      yield* Effect.promise(() => stop(victim));
    }
    if (!(yield* allowed)) return yield* Effect.fail("inactive" as const);
    if (blocked()) return yield* Effect.fail("busy" as const);
    const lastUsed = yield* Clock.currentTimeMillis;
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const session = yield* Effect.try({ try: start, catch: failed });
        const ready = yield* Effect.tryPromise({ try: session.initialize, catch: failed }).pipe(
          Effect.timeout("15 seconds"),
          Effect.isSuccess,
          Effect.tap(
            Effect.fnUntraced(function* (ok) {
              if (ok || worker.stopping) return;
              yield* Cache.set(cooldown, key, undefined);
              void stop(worker);
            }),
          ),
          Effect.forkIn(scope),
        );
        const worker: Worker = { key, session, ready, pending: 0, lastUsed };
        workers.add(worker);
        active.openUnsafe();
        return worker;
      }),
    );
  }, admission.withPermits(1));

  const acquire = Effect.fn("WorkspaceLanguage.acquire")(
    function* (key: ServerKey, input: ProjectLanguageInput, allowed: Effect.Effect<boolean>) {
      const existing = find(key);
      if (existing) return existing;
      if (input.contents === undefined) return yield* Effect.fail("stale" as const);
      if (yield* Cache.has(cooldown, key)) return yield* Effect.fail("failed" as const);
      const adapter = yield* Effect.tryPromise({
        try: () => import("./WorkspaceLanguageProtocol.ts"),
        catch: failed,
      });
      const launch = yield* Effect.tryPromise({
        try: () =>
          adapter.resolveLaunch(key.root, key.language, hostEnv, platform, arch, resolveExecutable),
        catch: failed,
      });
      if (!launch) return yield* Effect.fail("missing" as const);
      const reserve = admit(key, () => adapter.start(key.root, launch), allowed);
      if (key.connectionId === null) return yield* reserve;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => waitingEditors++),
        () => reserve,
        () => Effect.sync(() => waitingEditors--),
      );
    },
    Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.fail("busy" as const) }),
  );

  const request = Effect.fn("WorkspaceLanguage.dispatch")(function* (
    key: ServerKey,
    input: ProjectLanguageInput,
    file: string,
    languageId: string,
    allowed: Effect.Effect<boolean>,
  ): Effect.fn.Return<ProjectLanguageResult> {
    const version = input.version;
    return yield* Effect.gen(function* () {
      const worker = yield* acquire(key, input, allowed);
      worker.pending++;
      return yield* Effect.gen(function* () {
        if (!(yield* Fiber.join(worker.ready))) {
          const unavailable = (yield* Cache.has(cooldown, key))
            ? ("failed" as const)
            : ("busy" as const);
          return { version, unavailable };
        }
        if (worker.stopping) return { version, unavailable: "busy" } as const;
        if (!(yield* allowed)) return { version, unavailable: "inactive" } as const;
        const answer = yield* Effect.tryPromise({
          try: (signal) => worker.session.request(input, file, languageId, signal),
          catch: failed,
        }).pipe(
          Effect.timeout(
            input.action === "hover" || input.action === "completion" ? "5 seconds" : "20 seconds",
          ),
          Effect.orElseSucceed(() => ({ version, unavailable: "failed" as const })),
        );
        return worker.stopping ? { version, unavailable: "busy" as const } : answer;
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            worker.pending--;
            worker.lastUsed = yield* Clock.currentTimeMillis;
          }),
        ),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          version,
          unavailable: typeof error === "string" ? error : ("failed" as const),
        }),
      ),
    );
  });

  const close = Effect.fn("WorkspaceLanguage.close")(function* (
    connectionId: string,
    input?: ProjectLanguageInput,
  ) {
    for (const worker of workers) {
      if (worker.key.connectionId !== connectionId) continue;
      if (!input) {
        void stop(worker);
        continue;
      }
      yield* Effect.tryPromise({
        try: () => worker.session.closeDocument(input),
        catch: failed,
      }).pipe(
        Effect.timeout("2 seconds"),
        Effect.catch(() =>
          Effect.sync(() => {
            void stop(worker);
          }),
        ),
      );
    }
  });
  return { request, close };
});
