import { assert, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ManagedPolicyDocument, TelemetryTier } from "@t3tools/contracts";
import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowedFor, relayLayer, relayTracingAllowed } from "./relayTracing.ts";

const tracerFor = (
  policy?: ManagedPolicyDocument,
  environment: NodeJS.ProcessEnv = { T3CODE_TELEMETRY_ENABLED: "true" },
  configuredTier: TelemetryTier = "off",
) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(
      relayLayer(
        { serviceName: "t3code-server", runtime: "node", client: "environment-server" },
        (set) => Effect.sync(() => set(configuredTier)),
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
      ).pipe(
        Layer.provide(ManagedPolicy.layerTest(policy)),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
      ),
    ),
  );

const tracesTo = (policy?: ManagedPolicyDocument) => Effect.map(tracerFor(policy), Option.isSome);

const staysLocal = (environment: NodeJS.ProcessEnv, configuredTier: TelemetryTier = "off") =>
  Effect.map(
    tracerFor(undefined, environment, configuredTier),
    Option.exists(
      (tracer) =>
        tracer.span({
          name: "relay.test",
          parent: Option.none(),
          annotations: Context.empty(),
          links: [],
          startTime: 0n,
          kind: "internal",
          root: true,
          sampled: true,
        }) instanceof Tracer.NativeSpan,
    ),
  );

it.effect("a policy with telemetry off stops relay tracing to T3 Connect", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* tracesTo());
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);

it.effect("keeps relay spans local without opt-in", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* staysLocal({}));
    assert.isFalse(yield* staysLocal({ T3CODE_TELEMETRY_ENABLED: "true" }));
    assert.isFalse(yield* staysLocal({}, "minimal"));
  }),
);

it.effect("keeps relay spans local while desktop consent is unknown", () =>
  Effect.gen(function* () {
    assert.isTrue(
      yield* staysLocal({
        T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
        T3CODE_TELEMETRY_ENABLED: "true",
      }),
    );
  }),
);

it.effect("waits for desktop shell discovery and honors a late opt-in", () =>
  Effect.sync(() => {
    const environment: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
    assert.isFalse(relayTracingAllowed(environment));

    delete environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
    assert.isFalse(relayTracingAllowed(environment));

    environment.T3CODE_TELEMETRY_ENABLED = "true";
    assert.isTrue(relayTracingAllowed(environment));

    environment.T3CODE_TELEMETRY_ENABLED = "false";
    assert.isFalse(relayTracingAllowed(environment));
  }),
);
it.effect("relay tracing waits for the desktop shell's telemetry opt-out", () => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  const environment: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
  return Effect.void.pipe(
    Effect.withSpan("relay.request"),
    RelayTracing.withRelayClientTracing,
    Effect.andThen(
      Effect.sync(() => {
        assert.isFalse(allowedFor(environment, undefined));
        // What desktop shell discovery does once ~/.zshrc turns telemetry off.
        environment.T3CODE_TELEMETRY_ENABLED = "false";
        delete environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
      }),
    ),
    Layer.effectDiscard,
    Layer.provide(
      relayLayer(
        { serviceName: "t3code-server", runtime: "node", client: "environment-server" },
        (set) => Effect.sync(() => set("minimal")),
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
      ),
    ),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
    Layer.build,
    Effect.scoped,
    Effect.andThen(Effect.sync(() => assert.strictEqual(fetchFn.mock.calls.length, 0))),
  );
});

it("reports the server's relay tracing policy to clients", () => {
  assert.isFalse(allowedFor({}, undefined));
  assert.isTrue(allowedFor({ T3CODE_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(allowedFor({ T3CODE_TELEMETRY_ENABLED: "false" }, undefined));
  assert.isFalse(allowedFor({ CI: "true" }, undefined));
  assert.isTrue(allowedFor({ CI: "true", T3CODE_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(allowedFor({}, undefined, "off"));
  assert.isFalse(allowedFor({ T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }, undefined, "full"));
  assert.isFalse(
    allowedFor(
      { T3CODE_TELEMETRY_ENABLED: "true" },
      { organization: "Example Corp", lockedSettings: [], limits: { telemetry: false } },
    ),
  );
});
