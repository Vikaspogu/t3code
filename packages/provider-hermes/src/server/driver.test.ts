import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HermesDriver } from "./driver.ts";
import { makeHermesAdapterV2 } from "./adapter.ts";
import { hermesDeliveryPaths } from "./media.ts";
import { vi } from "vite-plus/test";

vi.mock("./adapter.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./adapter.ts")>();
  return { ...actual, makeHermesAdapterV2: vi.fn(actual.makeHermesAdapterV2) };
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.mocked(makeHermesAdapterV2).mockClear();
});

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it("collects distinct MEDIA deliveries under the Hermes profile's generated directory", () => {
  const root = "/home/test/.hermes/cache/generated";
  const image = `${root}/images/chart.png`;
  const report = `${root}/reports/weekly report.pdf`;
  const reply = [
    `MEDIA:${image}`,
    `MEDIA: ${report}`,
    `MEDIA:${image}`,
    `![preview](${root}/images/preview.png)`,
    `${root}/images/mentioned.png`,
    `See MEDIA:${root}/images/mentioned.png`,
    "MEDIA:https://example.com/remote.png",
    "MEDIA:/home/test/.hermes/uploads/input.png",
    `MEDIA:${root}-other/chart.png`,
    `MEDIA:${root}/../uploads/escape.png`,
    `MEDIA:${root}/reports/secrets.json`,
    `MEDIA:${root}/unknown.bin`,
  ].join("\r\n");

  expect(hermesDeliveryPaths(reply, "/home/test/.hermes")).toEqual([image, report]);
  expect(hermesDeliveryPaths(reply, "/other")).toEqual([]);
});

it("ignores MEDIA examples in Markdown while keeping actual deliveries", () => {
  const root = "/profile/cache/generated";
  const reply = [
    `MEDIA:${root}/images/chart.png`,
    "",
    "~~~text",
    `MEDIA:${root}/images/example.png`,
    "~~~",
    "",
    `    MEDIA:${root}/images/indented.png`,
    "",
    "<!--",
    `MEDIA:${root}/reports/hidden.pdf`,
    "-->",
    "",
    `MEDIA:${root}/reports/weekly.pdf`,
  ].join("\n");

  expect(hermesDeliveryPaths(reply, "/profile")).toEqual([
    `${root}/images/chart.png`,
    `${root}/reports/weekly.pdf`,
  ]);
});

it.layer(layerTest)("HermesDriver", (it) => {
  it.effect("expands a saved home-relative state directory before probing", () =>
    Effect.gen(function* () {
      globalThis.fetch = async () => new Response("denied", { status: 401 });
      const config = {
        ...HermesDriver.defaultConfig(),
        endpoint: "ws://hermes.test/api/ws",
        profileId: "/profile",
        principalId: "uid:1000",
      };
      const instance = yield* HermesDriver.create({
        instanceId: ProviderInstanceId.make("hermes-test"),
        displayName: "Hermes test",
        enabled: true,
        config,
        environment: [
          { name: "HERMES_SESSION_TOKEN", value: "secret", sensitive: true },
          { name: "HERMES_GATEWAY_URL", value: config.endpoint, sensitive: true },
          { name: "HERMES_STATE_DIR", value: "~/.hermes/t3", sensitive: true },
          { name: "HERMES_ALLOW_CLEARTEXT", value: "1", sensitive: false },
        ],
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/ada"));

      expect(makeHermesAdapterV2).toHaveBeenCalledWith(
        expect.objectContaining({ enableTextTurns: true }),
      );
      const snapshot = yield* instance.snapshot.refresh;
      expect(snapshot.status).toBe("error");
      expect(snapshot.auth.status).toBe("unauthenticated");
      expect(snapshot.message).toContain("401");
      expect(snapshot.message).not.toContain("HERMES_STATE_DIR");
    }),
  );

  it.effect("does not inherit process Hermes secrets for an instance endpoint", () =>
    Effect.gen(function* () {
      vi.stubEnv("HERMES_SESSION_TOKEN", "global-secret");
      vi.stubEnv("HERMES_GATEWAY_URL", "ws://global.test/api/ws");
      vi.stubEnv("HERMES_STATE_DIR", "/external/global-hermes");
      vi.stubEnv("HERMES_ALLOW_CLEARTEXT", "1");
      try {
        const config = {
          ...HermesDriver.defaultConfig(),
          endpoint: "ws://instance.test/api/ws",
          profileId: "/profile",
          principalId: "uid:1000",
        };
        const instance = yield* HermesDriver.create({
          instanceId: ProviderInstanceId.make("hermes-test"),
          displayName: "Hermes test",
          enabled: true,
          config,
          environment: [
            { name: "HERMES_GATEWAY_URL", value: config.endpoint, sensitive: true },
            { name: "HERMES_STATE_DIR", value: "/external/instance-hermes", sensitive: true },
          ],
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/ada"));

        const snapshot = yield* instance.snapshot.refresh;
        expect(snapshot.status).toBe("warning");
        expect(snapshot.message).toContain("Set the Hermes token");
      } finally {
        vi.unstubAllEnvs();
      }
    }),
  );

  it.effect("reads remote media files over the Hermes Gateway download endpoint", () =>
    Effect.gen(function* () {
      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> =
        [];
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        requests.push({
          url,
          headers: Object.fromEntries(headers.entries()),
        });
        expect(init?.redirect).toBe("error");
        expect(headers.get("x-hermes-session-token")).toBe("secret");
        const requestedPath = new URL(url).searchParams.get("path");
        if (requestedPath !== "/opt/data/bedroom-ideas/vanity.png") {
          return new Response("Not Found", { status: 404 });
        }
        if (headers.get("if-none-match") === '"etag-1"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
        }
        const range = headers.get("range");
        if (range === "bytes=0-0") {
          return new Response(payload.subarray(0, 1), {
            status: 206,
            headers: {
              "content-range": `bytes 0-0/${payload.byteLength}`,
              "content-length": "1",
              "accept-ranges": "bytes",
              etag: '"etag-1"',
            },
          });
        }
        if (range === "bytes=0-3") {
          return new Response(payload.subarray(0, 4), {
            status: 206,
            headers: {
              "content-range": `bytes 0-3/${payload.byteLength}`,
              "content-length": "4",
              "accept-ranges": "bytes",
              etag: '"etag-1"',
            },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: {
            "content-length": String(payload.byteLength),
            "accept-ranges": "bytes",
            etag: '"etag-1"',
          },
        });
      };

      const config = {
        ...HermesDriver.defaultConfig(),
        endpoint: "wss://hermes.test/api/ws",
        profileId: "/profile",
        principalId: "uid:1000",
      };
      const instance = yield* HermesDriver.create({
        instanceId: ProviderInstanceId.make("hermes-media"),
        displayName: "Hermes media",
        enabled: true,
        config,
        environment: [
          { name: "HERMES_SESSION_TOKEN", value: "secret", sensitive: true },
          { name: "HERMES_GATEWAY_URL", value: config.endpoint, sensitive: true },
          { name: "HERMES_STATE_DIR", value: "/external/hermes-media", sensitive: true },
        ],
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/ada"));

      expect(instance.remoteMedia).toBeDefined();
      const remoteMedia = instance.remoteMedia!;
      expect(remoteMedia.targetKey).toBe("https://hermes.test");
      requests.length = 0;

      const stat = yield* remoteMedia.statMediaFile({
        path: "/opt/data/bedroom-ideas/vanity.png",
        maxHeaderBytes: 4,
      });
      expect(stat).toEqual({
        filePath: "/opt/data/bedroom-ideas/vanity.png",
        sizeBytes: payload.byteLength,
        headerBytes: payload.subarray(0, 4),
        revision: '"etag-1"',
      });
      expect(requests[0]?.url).toBe(
        "https://hermes.test/api/fs/download?path=%2Fopt%2Fdata%2Fbedroom-ideas%2Fvanity.png",
      );

      const head = yield* remoteMedia.openMediaFile({
        path: "/opt/data/bedroom-ideas/vanity.png",
        range: "bytes=0-3",
        method: "HEAD",
      });
      expect(head).toMatchObject({
        status: 200,
        contentLength: payload.byteLength,
        acceptRanges: "bytes",
        etag: '"etag-1"',
      });
      expect(requests.at(-1)?.headers.range).toBe("bytes=0-0");

      const partial = yield* remoteMedia.openMediaFile({
        path: "/opt/data/bedroom-ideas/vanity.png",
        range: "bytes=0-3",
        ifRange: '"etag-1"',
        ifModifiedSince: "Wed, 21 Oct 2015 07:28:00 GMT",
      });
      expect(partial?.status).toBe(206);
      expect(partial?.contentRange).toBe(`bytes 0-3/${payload.byteLength}`);
      expect(requests.at(-1)?.headers["if-range"]).toBe('"etag-1"');
      expect(requests.at(-1)?.headers["if-modified-since"]).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
      const partialChunks = yield* Stream.runCollect(partial!.body);
      expect(Buffer.concat(Array.from(partialChunks))).toEqual(Buffer.from(payload.subarray(0, 4)));

      const notModified = yield* remoteMedia.openMediaFile({
        path: "/opt/data/bedroom-ideas/vanity.png",
        ifNoneMatch: '"etag-1"',
      });
      expect(notModified?.status).toBe(304);

      const missing = yield* remoteMedia.statMediaFile({
        path: "/opt/data/bedroom-ideas/missing.png",
      });
      expect(missing).toBeNull();
    }),
  );

  it.effect("refuses remote media reads over cleartext non-loopback endpoints by default", () =>
    Effect.gen(function* () {
      let called = false;
      globalThis.fetch = async () => {
        called = true;
        return new Response("ok", { status: 200 });
      };
      const config = {
        ...HermesDriver.defaultConfig(),
        endpoint: "ws://hermes.test/api/ws",
        profileId: "/profile",
        principalId: "uid:1000",
      };
      const instance = yield* HermesDriver.create({
        instanceId: ProviderInstanceId.make("hermes-cleartext"),
        displayName: "Hermes cleartext",
        enabled: true,
        config,
        environment: [
          { name: "HERMES_SESSION_TOKEN", value: "secret", sensitive: true },
          { name: "HERMES_GATEWAY_URL", value: config.endpoint, sensitive: true },
          { name: "HERMES_STATE_DIR", value: "/external/hermes-cleartext", sensitive: true },
        ],
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/ada"));

      called = false;
      const stat = yield* instance.remoteMedia!.statMediaFile({
        path: "/opt/data/bedroom-ideas/vanity.jpg",
      });
      expect(stat).toBeNull();
      expect(called).toBe(false);
    }),
  );
});
