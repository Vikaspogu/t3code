import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";

import { setConnectionTracesEnabled } from "./diagnosticsSetting";
import * as Tracing from "./tracing";

const preferences = vi.hoisted(() => ({
  load: vi.fn<() => Promise<{ readonly connectionTracesEnabled?: boolean }>>(async () => ({})),
}));

vi.mock("../../persistence/imperative", () => ({ loadPreferences: preferences.load }));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

const layerTracingTo = (fetchFn: typeof fetch, tracing = Tracing) =>
  tracing
    .layerFromConfig(
      {
        tracesUrl: "https://api.axiom.test/v1/traces",
        tracesDataset: "mobile-traces",
        tracesToken: "public-ingest-token",
      },
      {
        appVariant: "test",
        serviceInstanceId: "test-instance",
        serviceVersion: "1.2.3",
      },
    )
    .pipe(Layer.provide(layerRemoteHttpClient(fetchFn)));

it.effect.each([false, true])("gates relay sends and preserves typed failures (%s)", (enabled) => {
  setConnectionTracesEnabled(enabled);
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  const layerTracing = layerTracingTo(fetchFn);
  const failure = { durationNanos: 1n };
  const layerTracedApplication = Layer.effectDiscard(
    Effect.fail(failure).pipe(
      Effect.withSpan("mobile.test.failed-span"),
      withRelayClientTracing,
      Effect.exit,
      Effect.flatMap((exit) => {
        const reason = exit._tag === "Failure" ? exit.cause.reasons[0] : undefined;
        return reason && Cause.isFailReason(reason)
          ? Effect.sync(() => {
              expect(reason.error).toBe(failure);
            })
          : Effect.die(new Error("Expected the original typed failure."));
      }),
    ),
  ).pipe(Layer.provide(layerTracing));

  return Layer.build(layerTracedApplication).pipe(
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => {
        expect(fetchFn).toHaveBeenCalledTimes(Number(enabled));
        if (!enabled) return;
        expect(new TextDecoder().decode(fetchFn.mock.calls[0]?.[1]?.body as Uint8Array)).toContain(
          "mobile.test.failed-span",
        );
      }),
    ),
  );
});

it.effect.each(["missing", "unreadable", "opted-in"] as const)(
  "honors loaded trace consent and explicit opt-in (%s)",
  (state) =>
    Effect.gen(function* () {
      vi.resetModules();
      const loaded = Promise.withResolvers<void>();
      using warning = vi.spyOn(console, "warn").mockImplementation(() => loaded.resolve());
      if (state === "unreadable") {
        preferences.load.mockRejectedValue(new Error("consent unavailable"));
      } else {
        preferences.load.mockResolvedValue({
          get connectionTracesEnabled() {
            loaded.resolve();
            return state === "opted-in" ? true : undefined;
          },
        });
      }
      const tracing = yield* Effect.promise(() => import("./tracing"));
      const consent = yield* Effect.promise(() => import("./diagnosticsSetting"));
      yield* Effect.promise(() => loaded.promise);
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
      const application = Layer.effectDiscard(
        Effect.void.pipe(Effect.withSpan("mobile.test.fresh-profile"), withRelayClientTracing),
      ).pipe(Layer.provide(layerTracingTo(fetchFn, tracing)));

      yield* Layer.build(application).pipe(Effect.scoped);
      expect(fetchFn).toHaveBeenCalledTimes(Number(state === "opted-in"));
      expect(warning).toHaveBeenCalledTimes(Number(state === "unreadable"));

      consent.setConnectionTracesEnabled(true);
      yield* Layer.build(application).pipe(Effect.scoped);
      expect(fetchFn).toHaveBeenCalledTimes(Number(state === "opted-in") + 1);
    }),
);
