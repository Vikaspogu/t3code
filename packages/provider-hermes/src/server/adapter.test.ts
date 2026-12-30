// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- These tests exercise a fake subprocess and its environment on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { HermesSettings } from "../settings.ts";
import {
  advanceHermesReplayCursor,
  asRuntimeDescription,
  HERMES_PROVIDER,
  makeHermesAdapterV2,
  sessionCreateToolsets,
} from "./adapter.ts";
import { HermesSessionStore } from "./gateway.ts";

const socketMock = vi.hoisted(() => ({
  current: null as unknown as new (
    url: URL,
    protocols: ReadonlyArray<string>,
    init: { headers: { origin: string } },
  ) => EventTarget,
}));
vi.mock("ws", () => ({
  default: class {
    static readonly OPEN = 1;
    constructor(url: URL, protocols: ReadonlyArray<string>, init: { headers: { origin: string } }) {
      return new socketMock.current(url, protocols, init);
    }
  },
}));
const decodeHermesSettings = Schema.decodeSync(HermesSettings);
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HermesSessionStore", () => {
  it("preserves the exact turn input across reopen and rejects a changed retry", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-turn-"));
    cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const path = NodePath.join(directory, "sessions.sqlite3");
    const store = new HermesSessionStore(path);
    const identity = {
      threadId: "thread-1",
      profileId: "profile-1",
      instanceId: "instance-1",
      principalId: "uid:1000",
      authorityEpoch: 1,
    };
    const reservation = store.reserve(identity);
    const turn = {
      ...identity,
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-1",
      text: "exact\ninput",
    };
    try {
      expect(() => store.reserveTextTurn(turn)).toThrow("session mapping");
      store.bind(identity.threadId, reservation.requestId, turn.sessionId);
      const payload = store.reserveTextTurn(turn);
      expect(payload).toEqual({
        session_id: "session-1",
        input_id: expect.any(String),
        text: "exact\ninput",
      });
      const reopened = new HermesSessionStore(path);
      try {
        expect(reopened.reserveTextTurn(turn)).toEqual(payload);
        expect(() =>
          reopened.reserveTextTurn({
            ...turn,
            image: {
              attachmentId: "image-1",
              filename: "image.png",
              mime: "image/png",
              contentBase64: "AAECAw==",
            },
          }),
        ).toThrow("different input");
        expect(() => reopened.reserveTextTurn({ ...turn, text: "changed" })).toThrow(
          "different input",
        );
        expect(() => reopened.reserveTextTurn({ ...turn, principalId: "uid:1001" })).toThrow(
          "session mapping",
        );
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  });

  it("does not reassign a retry while another turn is unresolved", () => {
    const store = new HermesSessionStore(
      NodePath.join(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-retry-guard-")),
        "state.sqlite3",
      ),
    );
    const identity = {
      threadId: "thread-1",
      profileId: "profile-1",
      instanceId: "instance-1",
      principalId: "uid:1000",
      authorityEpoch: 1,
    };
    try {
      const reservation = store.reserve(identity);
      store.bind(identity.threadId, reservation.requestId, "session-1");
      const completedTurn = {
        ...identity,
        sessionId: "session-1",
        runId: "run-complete",
        attemptId: "attempt-old",
        text: "complete",
      };
      const completed = store.reserveTextTurn(completedTurn);
      const started = {
        admission_id: "admission-complete",
        ref: { profile_id: identity.profileId, session_id: "session-1" },
        sequence: 1,
        status: "started",
        outcome: null,
        authority_epoch: 1,
        execution_generation: 1,
      };
      store.recordTextTurnReceipt(completed.input_id, started);
      store.recordTextTurnReceipt(completed.input_id, {
        ...started,
        status: "terminal",
        outcome: "completed",
      });
      store.reserveTextTurn({
        ...completedTurn,
        runId: "run-pending",
        attemptId: "attempt-pending",
      });
      expect(() => store.reserveTextTurn({ ...completedTurn, attemptId: "attempt-new" })).toThrow(
        "unresolved",
      );
      expect(store.getTextTurnSubmission(completedTurn)?.input_id).toBe(completed.input_id);
    } finally {
      store.close();
    }
  });

  it("keeps image intent immutable across turn reservation retries", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-image-intent-"));
    cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const store = new HermesSessionStore(NodePath.join(directory, "sessions.sqlite3"));
    try {
      const identity = {
        threadId: "thread-1",
        profileId: "profile-1",
        instanceId: "instance-1",
        principalId: "uid:1000",
        authorityEpoch: 1,
      };
      const { requestId } = store.reserve(identity);
      const sessionId = "session-1";
      store.bind(identity.threadId, requestId, sessionId);
      const turn = {
        ...identity,
        sessionId,
        runId: "run-1",
        attemptId: "attempt-1",
        text: "original",
      };
      const image = {
        attachmentId: "image-1",
        filename: "image.png",
        mime: "image/png" as const,
        contentBase64: "AAECAw==",
      };
      const imageTurn = { ...turn, image };
      const { input_id: inputId } = store.reserveTextTurn(imageTurn);
      expect(() => store.reserveTextTurn(turn)).toThrow("different input");
      store.claimPendingImage(inputId);
      store.recordAttachedImage({
        inputId,
        attachmentId: image.attachmentId,
        path: "/profile/cache/images/image.png",
        mime: image.mime,
        bytes: 4,
      });
      expect(() =>
        store.reserveTextTurn({
          ...turn,
          image: { ...image, contentBase64: "BAUGBw==" },
        }),
      ).toThrow("different input");
      const { contentBase64, ...metadata } = image;
      expect(
        store.reserveTextTurn({
          ...turn,
          image: { contentBase64, ...metadata },
        }).input_id,
      ).toBe(inputId);
      expect(store.getPendingImage(inputId)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("journals the exact admission and retains its terminal receipt across reopen", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-receipt-"));
    cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const path = NodePath.join(directory, "sessions.sqlite3");
    const identity = {
      threadId: "thread-1",
      profileId: "profile-1",
      instanceId: "instance-1",
      principalId: "uid:1000",
      authorityEpoch: 1,
    };
    const sessionId = "session-1";
    const started = {
      admission_id: "admission-1",
      ref: { profile_id: identity.profileId, session_id: sessionId },
      sequence: 1,
      status: "started",
      outcome: null,
      authority_epoch: 1,
      execution_generation: 2,
    };
    const terminal = { ...started, status: "terminal", outcome: "completed" };
    const store = new HermesSessionStore(path);
    let inputId: string;
    try {
      const reservation = store.reserve(identity);
      store.bind(identity.threadId, reservation.requestId, sessionId);
      inputId = store.reserveTextTurn({
        ...identity,
        sessionId,
        runId: "run-1",
        attemptId: "attempt-1",
        text: "input",
      }).input_id;
      expect(() =>
        store.recordTextTurnReceipt(inputId, {
          ...started,
          authority_epoch: 2,
        }),
      ).toThrow();
      expect(() =>
        store.recordTextTurnReceipt(inputId, {
          ...started,
          ref: { ...started.ref, session_id: "other" },
        }),
      ).toThrow();
      expect(store.getTextTurnReceipt(inputId)).toBeNull();
      const next = {
        ...identity,
        sessionId,
        runId: "run-2",
        attemptId: "attempt-2",
        text: "next",
      };
      const secondConnection = new HermesSessionStore(path);
      try {
        expect(() => secondConnection.reserveTextTurn(next)).toThrow("unresolved");
        expect(store.recordTextTurnReceipt(inputId, started)).toEqual(started);
        expect(() => secondConnection.reserveTextTurn(next)).toThrow("unresolved");
        const prompt = {
          kind: "approval",
          prompt_id: "approval-1",
          execution_generation: 2,
          command: "example",
          choices: ["deny"],
        };
        expect(store.recordTextTurnInteraction(inputId, "admission-1", prompt).state).toBe(
          "pending",
        );
        store.settleTextTurnInteraction(inputId, "approval-1", "resolved");
        expect(store.recordTextTurnInteraction(inputId, "admission-1", prompt).state).toBe(
          "resolved",
        );
        expect(store.settleTextTurnInteraction(inputId, "approval-1", "resolved")).toBe("resolved");
        expect(store.settleTextTurnInteraction(inputId, "approval-1", "expired")).toBe("resolved");
        expect(() => store.settleTextTurnInteraction(inputId, "missing", "resolved")).toThrow(
          "missing or contradicts",
        );
      } finally {
        secondConnection.close();
      }
      expect(() =>
        store.recordTextTurnReceipt(inputId, {
          ...terminal,
          admission_id: "other",
        }),
      ).toThrow();
      expect(() =>
        store.recordTextTurnReceipt(inputId, {
          ...terminal,
          execution_generation: 3,
        }),
      ).toThrow();
      expect(store.recordTextTurnReceipt(inputId, terminal)).toEqual(terminal);
    } finally {
      store.close();
    }
    const reopened = new HermesSessionStore(path);
    try {
      expect(reopened.getTextTurnReceipt(inputId)).toEqual(terminal);
      expect(() => reopened.recordTextTurnReceipt(inputId, started)).toThrow();
      expect(reopened.recordTextTurnReceipt(inputId, terminal)).toEqual(terminal);
      const replacement = reopened.reserveFresh(identity);
      reopened.bindFresh(replacement.threadId, replacement.requestId, sessionId, "session-2");
      expect(() =>
        reopened.reserveTextTurn({
          ...identity,
          sessionId: "session-2",
          runId: "run-1",
          attemptId: "attempt-1",
          text: "input",
        }),
      ).toThrow(/different input|unresolved/);
      expect(
        reopened.reserveTextTurn({
          ...identity,
          sessionId: "session-2",
          runId: "run-2",
          attemptId: "attempt-2",
          text: "next",
        }).input_id,
      ).not.toBe(inputId);
    } finally {
      reopened.close();
    }
  });
  it("reserves before create, persists the binding, and rejects identity drift", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-store-"));
    cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const path = NodePath.join(directory, "state.sqlite3");
    const identity = {
      threadId: "thread-a",
      profileId: "/profile",
      instanceId: "instance-a",
      principalId: "uid:1000",
      authorityEpoch: 4,
    };
    const first = new HermesSessionStore(path);
    const reservation = first.reserve(identity);
    expect(reservation.sessionId).toBeNull();
    expect(first.reserve(identity).requestId).toBe(reservation.requestId);
    first.bind(reservation.threadId, reservation.requestId, "session-a");
    const unbound = first.reserve({ ...identity, threadId: "thread-unbound" });
    const reReserved = first.reserve({
      ...identity,
      threadId: "thread-unbound",
      instanceId: "instance-b",
    });
    expect(reReserved.requestId).not.toBe(unbound.requestId);
    expect(reReserved.instanceId).toBe("instance-b");
    first.close();

    const reopened = new HermesSessionStore(path);
    cleanups.push(() => reopened.close());
    expect(reopened.get("thread-a")?.sessionId).toBe("session-a");
    expect(() => reopened.reserve({ ...identity, instanceId: "instance-b" })).toThrow(/identity/);
    expect(() => reopened.reserveFresh({ ...identity, principalId: "uid:other" })).toThrow(
      /identity/,
    );
    expect(() => reopened.reserveFresh({ ...identity, profileId: "/other" })).toThrow(/identity/);
    expect(() => reopened.reserveFresh({ ...identity, authorityEpoch: 3 })).toThrow(/epoch/);
    expect(reopened.reserve({ ...identity, threadId: "thread-b" }).requestId).not.toBe(
      reservation.requestId,
    );
    const activeTurn = reopened.reserveTextTurn({
      ...identity,
      sessionId: "session-a",
      runId: "run-fresh",
      attemptId: "attempt-a",
      text: "retry",
    });
    expect(() => reopened.reserveFresh(identity)).toThrow(/unresolved turn/);
    const activeReceipt = {
      admission_id: "admission-active",
      ref: { profile_id: identity.profileId, session_id: "session-a" },
      sequence: 1,
      status: "started",
      outcome: null,
      authority_epoch: identity.authorityEpoch,
      execution_generation: 1,
    };
    reopened.recordTextTurnReceipt(activeTurn.input_id, activeReceipt);
    reopened.recordTextTurnReceipt(activeTurn.input_id, {
      ...activeReceipt,
      status: "terminal",
      outcome: "completed",
    });
    const fresh = reopened.reserveFresh(identity);
    expect(fresh.sessionId).toBe("session-a");
    expect(reopened.reserveFresh(identity).requestId).toBe(fresh.requestId);
    const pendingAuthority = reopened.reserveFresh({
      ...identity,
      instanceId: "instance-pending",
    });
    expect(pendingAuthority.requestId).not.toBe(fresh.requestId);
    expect(() =>
      reopened.reserveFresh({
        ...identity,
        instanceId: "instance-pending",
        authorityEpoch: 3,
      }),
    ).toThrow(/epoch/);
    expect(reopened.reserveFresh({ ...identity, instanceId: "instance-pending" }).requestId).toBe(
      pendingAuthority.requestId,
    );
    const racingTurn = reopened.reserveTextTurn({
      ...identity,
      sessionId: "session-a",
      runId: "run-racing",
      attemptId: "attempt-racing",
      text: "racing",
    });
    expect(() =>
      reopened.bindFresh(
        pendingAuthority.threadId,
        pendingAuthority.requestId,
        pendingAuthority.sessionId,
        "session-b",
      ),
    ).toThrow(/unresolved turn/);
    reopened.recordTextTurnReceipt(racingTurn.input_id, {
      ...activeReceipt,
      admission_id: "admission-racing",
    });
    reopened.recordTextTurnReceipt(racingTurn.input_id, {
      ...activeReceipt,
      admission_id: "admission-racing",
      status: "terminal",
      outcome: "completed",
    });
    expect(() =>
      reopened.bindFresh(fresh.threadId, fresh.requestId, fresh.sessionId, "session-stale"),
    ).toThrow(/missing/);
    expect(fresh.requestId).not.toBe(reservation.requestId);
    expect(reopened.get("thread-a")?.sessionId).toBe("session-a");
    reopened.bindFresh(
      pendingAuthority.threadId,
      pendingAuthority.requestId,
      pendingAuthority.sessionId,
      "session-b",
    );
    expect(
      reopened.bindFresh(
        pendingAuthority.threadId,
        pendingAuthority.requestId,
        pendingAuthority.sessionId,
        "session-b",
      ),
    ).toEqual(reopened.get("thread-a"));
    expect(reopened.get("thread-a")?.sessionId).toBe("session-b");
    expect(() =>
      reopened.reserveTextTurn({
        ...identity,
        instanceId: "instance-pending",
        sessionId: "session-a",
        runId: "run-stale",
        attemptId: "attempt-stale",
        text: "stale",
      }),
    ).toThrow(/durable session mapping/);
    expect(() =>
      reopened.reserveTextTurn({
        ...identity,
        instanceId: "instance-pending",
        sessionId: "session-b",
        runId: "run-fresh",
        attemptId: "attempt-b",
        text: "retry",
      }),
    ).toThrow(/different input|unresolved/);
    const unboundFresh = reopened.reserveFresh({
      ...identity,
      threadId: "thread-unbound",
    });
    expect(unboundFresh.requestId).not.toBe(reReserved.requestId);
    expect(reopened.reserveFresh({ ...identity, threadId: "thread-unbound" }).requestId).toBe(
      unboundFresh.requestId,
    );
    const drifted = reopened.reserveFresh({
      ...identity,
      instanceId: "instance-b",
    });
    expect(drifted.sessionId).toBe("session-b");
    expect(reopened.get("thread-a")?.sessionId).toBe("session-b");
    expect(reopened.get("thread-a")?.instanceId).toBe("instance-pending");
    reopened.bindFresh(drifted.threadId, drifted.requestId, drifted.sessionId, "session-c");
    expect(reopened.get("thread-a")).toMatchObject({
      instanceId: "instance-b",
      sessionId: "session-c",
    });
  });
});

describe("Hermes plugin settings", () => {
  it("defaults to profile toolsets with plugin RPC enabled", () => {
    const settings = decodeHermesSettings({});
    expect(settings.pluginsEnabled).toBe(true);
    expect(settings.pluginRpcEnabled).toBe(true);
    expect(sessionCreateToolsets(settings)).toBeUndefined();
  });

  it("disables every toolset when plugins are off", () => {
    const settings = decodeHermesSettings({ pluginsEnabled: false, toolsets: "trek" });
    expect(sessionCreateToolsets(settings)).toEqual([]);
  });

  it("trims an explicit toolset allowlist", () => {
    const settings = decodeHermesSettings({ toolsets: " trek, ivan_paperless, ,ivan_media " });
    expect(sessionCreateToolsets(settings)).toEqual(["trek", "ivan_paperless", "ivan_media"]);
  });
  it("accepts a base runtime regardless of the plugin RPC setting", () => {
    const runtime = {
      profile_id: "/profile",
      instance_id: "instance-a",
      authority_epoch: 4,
      capabilities: ["durable-admission-v1", "event-replay-v1"],
    };
    expect(asRuntimeDescription(runtime)).toEqual(runtime);
  });
});

describe("Hermes replay cursor", () => {
  it("stays monotonic when listener and turn frames interleave", () => {
    let cursor: { epoch: string; sequence: number } | null = null;
    cursor = advanceHermesReplayCursor(cursor, { epoch: "epoch-a", sequence: 1 });
    cursor = advanceHermesReplayCursor(cursor, { epoch: "epoch-a", sequence: 3 });
    cursor = advanceHermesReplayCursor(cursor, { epoch: "epoch-a", sequence: 2 });
    expect(cursor).toEqual({ epoch: "epoch-a", sequence: 3 });
    expect(advanceHermesReplayCursor(cursor, { epoch: "epoch-a", sequence: 4 })).toEqual({
      epoch: "epoch-a",
      sequence: 4,
    });
    expect(advanceHermesReplayCursor(cursor, { epoch: "epoch-b", sequence: 1 })).toEqual({
      epoch: "epoch-b",
      sequence: 1,
    });
  });
});

describe("HermesAdapterV2 G1 lifecycle", () => {
  it.effect("creates once, resumes the exact session, and leaves turns disabled", () =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-adapter-"));
      cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
      const calls: Array<{
        method: string;
        params: Record<string, unknown>;
      }> = [];

      const pluginSubscribed = Deferred.makeUnsafe<void>();
      const runtime = {
        profile_id: "/profile",
        instance_id: "instance-a",
        authority_epoch: 4,
        capabilities: ["durable-admission-v1", "event-replay-v1", "plugin-rpc-v1"],
      };
      const sockets: Array<{
        close: () => void;
        dispatchEvent: (event: Event) => boolean;
      }> = [];
      let failResume = false;
      let dropAfterDescribe = false;
      let resumeEpoch = runtime.authority_epoch;
      let redirectedSessionId: string | undefined;
      let failSend = false;
      let malformedMessage = false;
      class MockWebSocket extends EventTarget {
        static readonly OPEN = 1;
        readyState = 0;

        constructor(
          url: URL,
          protocols: ReadonlyArray<string>,
          init: { headers: { origin: string } },
        ) {
          super();
          sockets.push(this);
          expect(url.searchParams.get("token")).toBeNull();
          expect(url.searchParams.get("native_dial")).toBe("browser");
          expect(protocols).toEqual(["hermes-gateway-v1", "hermes-gateway-ticket.ticket-a"]);
          expect(init.headers.origin).toBe("http://hermes.test");
          queueMicrotask(() => {
            this.readyState = MockWebSocket.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }

        send(data: string, callback: (error?: Error) => void): void {
          if (failSend) {
            callback(new Error("send failed"));
            return;
          }
          callback();
          const rpc = JSON.parse(data);
          const params = rpc.params ?? {};
          calls.push({ method: rpc.method, params });
          const result =
            rpc.method === "runtime.describe"
              ? runtime
              : rpc.method === "session.create"
                ? {
                    session_id:
                      calls.filter(({ method }) => method === "session.create").length > 1
                        ? "session-b"
                        : "session-a",
                  }
                : rpc.method === "session.resume"
                  ? {
                      session_id: redirectedSessionId ?? params.session_id,
                      authority_epoch: resumeEpoch,
                      execution_generation: 0,
                    }
                  : rpc.method === "tools.show"
                    ? {
                        sections: [
                          {
                            name: "ivan_personal",
                            tools: [
                              { name: "plugin.ivan_personal.echo", description: "Echo parameters" },
                            ],
                          },
                        ],
                      }
                    : rpc.method === "plugin.ivan_personal.echo"
                      ? { echo: { message: params.message } }
                      : null;
          queueMicrotask(() => {
            const dropping = dropAfterDescribe && rpc.method === "runtime.describe";
            // A queued response can be delivered after the transport stops accepting writes.
            if (dropping) this.readyState = 2;
            this.dispatchEvent(
              new MessageEvent("message", {
                data: malformedMessage
                  ? "{"
                  : JSON.stringify({
                      jsonrpc: "2.0",
                      id: rpc.id,
                      ...(failResume && rpc.method === "session.resume"
                        ? {
                            error: { code: -32601, message: "resume failed" },
                          }
                        : { result }),
                    }),
              }),
            );
            if (rpc.method === "session.resume") {
              Deferred.doneUnsafe(pluginSubscribed, Effect.void);
            }
            if (dropping) this.close();
          });
        }

        close(): void {
          this.readyState = 3;
          this.dispatchEvent(new Event("close"));
        }
      }
      socketMock.current = MockWebSocket;
      const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) =>
        Response.json({ ticket: "ticket-a" }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const settings = decodeHermesSettings({
        enabled: true,
        endpoint: "ws://hermes.test/api/ws",
        profileId: "/profile",
        principalId: "uid:1000",
      });
      process.env.HERMES_SESSION_TOKEN = "secret";
      process.env.HERMES_GATEWAY_URL = settings.endpoint;
      process.env.HERMES_STATE_DIR = NodePath.join(directory, "state");
      process.env.HERMES_ALLOW_CLEARTEXT = "1";
      NodeFS.mkdirSync(NodePath.join(directory, "work"), { recursive: true });
      cleanups.push(() => {
        delete process.env.HERMES_SESSION_TOKEN;
        delete process.env.HERMES_GATEWAY_URL;
        delete process.env.HERMES_STATE_DIR;
        delete process.env.HERMES_ALLOW_CLEARTEXT;
      });
      const threadId = ThreadId.make("thread-a");
      const instanceId = ProviderInstanceId.make("hermes-test");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = {
        cwd: NodePath.join(directory, "work"),
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      const providerSessionId = ProviderSessionId.make("provider-session-a");
      const adapter = makeHermesAdapterV2({
        instanceId,
        settings,
        enableTextTurns: false,
      });
      const capabilities = yield* adapter.getCapabilities();
      expect(capabilities.threads.canRollbackThread).toBe(false);
      expect(capabilities.tools.supportsMcpTools).toBe(false);
      expect(capabilities.tools.artifactLibraryChannel).toBeUndefined();
      expect(capabilities.turns.supportsInterrupt).toBe(false);
      expect(capabilities.streaming.streamsAssistantText).toBe(false);
      expect(capabilities.approvals.supportsCommandApproval).toBe(false);

      const thread = yield* Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const ensured = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            forceNewNativeThread: true,
          });
          expect(fetchMock.mock.calls[0]![0].toString()).toBe(
            "http://hermes.test/api/webapp/socket-ticket?socket=gateway",
          );
          expect(fetchMock.mock.calls[0]![1]?.headers).toEqual({
            "X-Hermes-Session-Token": "secret",
          });
          expect(fetchMock.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
          const pluginEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Deferred.await(pluginSubscribed);
          yield* Stream.runForEach(opened.events, (event) => Queue.offer(pluginEvents, event)).pipe(
            Effect.forkScoped,
          );
          sockets.at(-1)!.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                method: "event",
                params: {
                  type: "plugin.ivan_personal.media_updated",
                  session_id: "session-a",
                  payload: { media_id: "media-1" },
                  replay_epoch: "epoch-a",
                  seq: 1,
                },
              }),
            }),
          );
          const pluginEvent = yield* Queue.take(pluginEvents);
          expect(pluginEvent).toMatchObject({
            type: "turn_item.updated",
            turnItem: {
              threadId,
              providerThreadId: ensured.id,
              type: "plugin_event",
              eventType: "plugin.ivan_personal.media_updated",
              payload: { media_id: "media-1" },
              status: "completed",
            },
          });
          sockets.at(-1)!.close();
          const repeated = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          expect(repeated.nativeThreadRef).toEqual(ensured.nativeThreadRef);
          expect(sockets).toHaveLength(2);
          expect(yield* opened.hermesPlugins!.listTools({ providerThread: ensured })).toEqual([
            {
              name: "plugin.ivan_personal.echo",
              toolset: "ivan_personal",
              description: "Echo parameters",
            },
          ]);
          expect(
            yield* opened.hermesPlugins!.invoke({
              providerThread: ensured,
              method: "plugin.ivan_personal.echo",
              params: { message: "hello" },
            }),
          ).toEqual({ echo: { message: "hello" } });
          expect(calls.at(-1)).toMatchObject({
            method: "plugin.ivan_personal.echo",
            params: { message: "hello", session_id: "session-a" },
          });
          expect(
            yield* opened
              .hermesPlugins!.invoke({
                providerThread: ensured,
                method: "tools.show",
                params: {},
              })
              .pipe(Effect.catch((error) => Effect.succeed(error))),
          ).toMatchObject({ detail: "Invalid Hermes plugin method" });
          runtime.capabilities = runtime.capabilities.filter((name) => name !== "plugin-rpc-v1");
          expect(
            yield* opened
              .hermesPlugins!.invoke({
                providerThread: ensured,
                method: "plugin.ivan_personal.echo",
                params: {},
              })
              .pipe(Effect.catch((error) => Effect.succeed(error))),
          ).toMatchObject({ detail: "Hermes runtime does not support plugin RPC" });
          runtime.capabilities.push("plugin-rpc-v1");
          sockets[0]!.dispatchEvent(new Event("close"));
          sockets[0]!.dispatchEvent(new MessageEvent("message", { data: "{" }));
          const adopted = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            existingProviderThread: {
              ...ensured,
              id: ProviderThreadId.make("provider-thread:adopted"),
              nativeThreadRef: null,
            },
          });
          expect(adopted.id).toBe("provider-thread:adopted");
          expect(
            (yield* Effect.flip(
              opened.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
                existingProviderThread: {
                  ...ensured,
                  nativeThreadRef: {
                    driver: HERMES_PROVIDER,
                    nativeId: "session-b",
                    strength: "strong",
                  },
                },
              }),
            ))._tag,
          ).toBe("ProviderAdapterProtocolError");
          expect((yield* opened.resumeThread({ providerThread: ensured })).nativeThreadRef).toEqual(
            ensured.nativeThreadRef,
          );
          const beforeDrop = calls.length;
          dropAfterDescribe = true;
          const dropped = yield* Effect.result(opened.resumeThread({ providerThread: ensured }));
          dropAfterDescribe = false;
          expect(calls.slice(beforeDrop).map(({ method }) => method)).toEqual(["runtime.describe"]);
          expect(dropped._tag).toBe("Failure");
          expect((yield* opened.resumeThread({ providerThread: ensured })).nativeThreadRef).toEqual(
            ensured.nativeThreadRef,
          );
          resumeEpoch = 5;
          expect(
            yield* Effect.flip(opened.resumeThread({ providerThread: ensured })),
          ).toMatchObject({
            _tag: "ProviderAdapterProtocolError",
            detail: "Invalid Hermes session.resume response",
            cause: {
              message: "Hermes session.resume authority epoch does not match runtime.describe",
            },
          });
          resumeEpoch = 4;
          const beforeRedirect = calls.length;
          redirectedSessionId = "session-b";
          expect(
            yield* Effect.flip(opened.resumeThread({ providerThread: ensured })),
          ).toMatchObject({
            detail: "Hermes resumed a different session",
          });
          expect(calls.slice(beforeRedirect)).toMatchObject([
            { method: "runtime.describe" },
            { method: "session.resume", params: { session_id: "session-a" } },
          ]);
          redirectedSessionId = undefined;
          runtime.instance_id = "instance-b";
          expect((yield* Effect.flip(opened.resumeThread({ providerThread: ensured })))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          runtime.instance_id = "instance-a";
          runtime.authority_epoch = 5;
          expect((yield* Effect.flip(opened.resumeThread({ providerThread: ensured })))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          runtime.authority_epoch = 4;
          runtime.profile_id = "relative-profile";
          expect(
            (yield* Effect.flip(
              opened.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
              }),
            ))._tag,
          ).toBe("ProviderAdapterProtocolError");
          runtime.profile_id = "C:\\profile";
          expect(
            (yield* Effect.flip(
              opened.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
              }),
            ))._tag,
          ).toBe("ProviderAdapterProtocolError");
          runtime.profile_id = "/other";
          expect(
            (yield* Effect.flip(
              opened.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
              }),
            ))._tag,
          ).toBe("ProviderAdapterProtocolError");
          runtime.profile_id = "/profile";
          expect(
            (yield* Effect.flip(
              opened.resumeThread({
                providerThread: {
                  ...ensured,
                  nativeThreadRef: {
                    driver: HERMES_PROVIDER,
                    nativeId: "session-b",
                    strength: "strong",
                  },
                },
              }),
            ))._tag,
          ).toBe("ProviderAdapterProtocolError");
          failResume = true;
          expect((yield* Effect.flip(opened.resumeThread({ providerThread: ensured })))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          failResume = false;
          failSend = true;
          expect((yield* Effect.flip(opened.resumeThread({ providerThread: ensured })))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          failSend = false;
          malformedMessage = true;
          expect((yield* Effect.flip(opened.resumeThread({ providerThread: ensured })))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          malformedMessage = false;
          sockets.at(-1)!.close();
          fetchMock.mockRejectedValueOnce(new Error("ticket failed"));
          expect((yield* Effect.flip(opened.resumeThread({ providerThread: ensured })))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          expect(
            (yield* opened.readThreadSnapshot({ providerThread: ensured })).providerThread,
          ).toEqual(ensured);
          expect(opened.canResumeAfterRestart).toBe(false);
          expect(opened.resumeTurn).toBeUndefined();
          expect((yield* Effect.flip(opened.startTurn({} as never)))._tag).toBe(
            "ProviderAdapterProtocolError",
          );
          const replacement = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            existingProviderThread: ensured,
            forceNewNativeThread: true,
          });
          expect(replacement.id).toBe(ensured.id);
          expect(replacement.nativeThreadRef?.nativeId).toBe("session-b");
          const disabledAdapter = makeHermesAdapterV2({
            instanceId,
            settings: decodeHermesSettings({ ...settings, pluginRpcEnabled: false }),
          });
          const disabled = yield* disabledAdapter.openSession({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          expect(
            yield* disabled
              .hermesPlugins!.invoke({
                providerThread: ensured,
                method: "plugin.ivan_personal.echo",
                params: {},
              })
              .pipe(Effect.catch((error) => Effect.succeed(error))),
          ).toMatchObject({ detail: "Hermes plugin RPC is disabled" });
          expect(
            yield* opened.hermesPlugins!.listTools({ providerThread: replacement }),
          ).toHaveLength(1);
          expect(
            yield* disabled.hermesPlugins!.listTools({ providerThread: replacement }),
          ).toHaveLength(1);
          const pluginsDisabled = yield* makeHermesAdapterV2({
            instanceId,
            settings: decodeHermesSettings({ ...settings, pluginsEnabled: false }),
          }).openSession({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          expect(
            yield* pluginsDisabled
              .hermesPlugins!.invoke({
                providerThread: ensured,
                method: "plugin.ivan_personal.echo",
                params: {},
              })
              .pipe(Effect.catch((error) => Effect.succeed(error))),
          ).toMatchObject({ detail: "Hermes plugin RPC is disabled" });
          return ensured;
        }),
      );
      expect(thread.nativeThreadRef?.nativeId).toBe("session-a");
      expect(calls.filter(({ method }) => method === "session.create")).toHaveLength(2);
      expect(calls.find(({ method }) => method === "session.create")?.params.request_id).toMatch(
        /^t3-/,
      );
      expect(calls.find(({ method }) => method === "session.create")?.params.cwd).toBe("/profile");
      expect(calls.find(({ method }) => method === "session.create")?.params).not.toHaveProperty(
        "toolsets",
      );
      expect(calls.filter(({ method }) => method === "session.resume").length).toBeGreaterThan(0);
    }),
  );
  it.effect("rejects endpoint, state-directory, and cleartext misconfiguration", () =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-config-"));
      cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
      const cwd = NodePath.join(directory, "work");
      NodeFS.mkdirSync(cwd);
      const settings = decodeHermesSettings({
        enabled: true,
        endpoint: "ws://hermes.test/api/ws",
        profileId: "/profile",
        principalId: "uid:1000",
      });
      const environment: NodeJS.ProcessEnv = {
        HERMES_SESSION_TOKEN: "secret",
        HERMES_GATEWAY_URL: "ws://other.test/api/ws",
        HERMES_STATE_DIR: NodePath.join(directory, "state"),
        HERMES_ALLOW_CLEARTEXT: "1",
      };
      const instanceId = ProviderInstanceId.make("hermes-test");
      const adapter = makeHermesAdapterV2({
        instanceId,
        settings,
        environment,
      });
      const input = {
        threadId: ThreadId.make("thread-config"),
        providerSessionId: ProviderSessionId.make("provider-session-config"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: {
          cwd,
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const,
      };
      const openError = () => Effect.scoped(Effect.flip(adapter.openSession(input)));
      expect((yield* openError())._tag).toBe("ProviderAdapterProtocolError");
      environment.HERMES_GATEWAY_URL = settings.endpoint;
      environment.HERMES_STATE_DIR = cwd;
      expect((yield* openError())._tag).toBe("ProviderAdapterProtocolError");
      environment.HERMES_STATE_DIR = NodePath.relative(
        process.cwd(),
        NodePath.join(directory, "state"),
      );
      expect(yield* openError()).toMatchObject({
        _tag: "ProviderAdapterProtocolError",
        detail: expect.stringContaining("absolute external HERMES_STATE_DIR"),
      });
      environment.HERMES_STATE_DIR = NodePath.join(directory, "state");
      delete environment.HERMES_ALLOW_CLEARTEXT;
      expect((yield* openError())._tag).toBe("ProviderAdapterProtocolError");
    }),
  );
});

describe("HermesAdapterV2 G2 text turns", () => {
  const threadId = ThreadId.make("thread-g2");
  const instanceId = ProviderInstanceId.make("hermes-g2");
  const modelSelection = { instanceId, model: "default" };

  const installSocket = () => {
    const state = {
      calls: [] as Array<{
        method: string;
        params: Record<string, unknown>;
        socket: number;
      }>,
      submissions: [] as Array<Record<string, unknown>>,
      admissions: new Map<
        string,
        { admission: string; text: string; outcome: string; ownerEpoch: number }
      >(),
      events: [] as Array<Record<string, unknown>>,
      sockets: [] as Array<{ close: () => void }>,
      dropNextSubmit: false,
      emitPluginEvents: false,
      dropNextResponse: false,
      omitSubmitResult: false,
      receiptOverride: null as null | "queued" | "started" | "unknown" | "terminal" | "unavailable",
      nextSessionId: null as string | null,
      resumeError: null as null | { readonly code: number; readonly message: string },
      failNextResponseSend: false,
      imageBytes: 4 as number | null,
      imageMime: "image/png" as string,
      imageAttachCount: 0,
      imageResponder: null as
        | null
        | ((
            params: Record<string, unknown>,
            index: number,
          ) => {
            readonly path: string;
            readonly mime: string;
            readonly bytes?: number | null;
          }),
      mediaAttachCount: 0,
      rejectMediaMethodNotFound: false,
      mediaResponder: null as
        | null
        | ((
            params: Record<string, unknown>,
            index: number,
          ) => {
            readonly path: string;
            readonly mime: string;
            readonly kind?: "video" | "audio";
            readonly bytes?: number | null;
          }),

      restartStatus: null as null | "queued" | "started" | "unknown" | "terminal",
      restartOutcome: "interrupted" as string | null,
      dropNextCleanup: false,
      interruptsBeforeSettlement: 0,
      wrongRecoveryIdentity: false,
      missingRecoveryPending: false,
      omitResumeState: false,
      resumePending: null as null | ReadonlyArray<Record<string, unknown>>,
      duplicateRecoveryPending: false,
      refuseSubmit: false,
      finishTurn: null as (() => void) | null,
      interruptAck: {} as {
        sessionId?: string;
        profileId?: string;
        instanceId?: string;
        authorityEpoch?: number;
        executionGeneration?: number;
      },
      replayMode: "normal" as "normal" | "gap" | "epoch" | "authority",
      wrongAdmission: false,
      wrongEventAuthority: false,
      nextOutcome: "completed" as "completed" | "interrupted" | "cancelled",
      queueBeforeStart: false,
      prompt: null as null | {
        kind: "approval" | "clarify";
        promptId: string;
        generation?: number;
        choices?: string[];
        duplicate?: boolean;
      },
      promptAnswers: [] as Array<Record<string, unknown>>,
      dropTurnStream: false,
      splitTurnStream: false,
      setCurrentAuthority: () => {},
      sequence: 0,
    };
    const runtime = {
      profile_id: "/profile",
      instance_id: "instance-a",
      authority_epoch: 4,
      capabilities: ["durable-admission-v1", "event-replay-v1", "plugin-rpc-v1"],
    };
    state.setCurrentAuthority = () => {
      runtime.instance_id = "instance-b";
      runtime.authority_epoch = 5;
    };
    const authorityFor = (socketNumber: number) =>
      state.restartStatus && socketNumber > 1
        ? 5
        : state.replayMode === "authority" && socketNumber > 1
          ? 5
          : runtime.authority_epoch;
    const instanceFor = (socketNumber: number) =>
      state.restartStatus && socketNumber > 1 ? "instance-b" : runtime.instance_id;
    class MockWebSocket extends EventTarget {
      static readonly OPEN = 1;
      readyState = 0;
      readonly socketNumber = state.sockets.length + 1;

      constructor() {
        super();
        state.sockets.push(this);
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN;
          this.dispatchEvent(new Event("open"));
        });
      }

      emit(frame: Record<string, unknown>): void {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
      }
      event(frame: Record<string, unknown>): void {
        this.emit({ id: null, method: "event", params: frame });
      }

      respond(id: unknown, result: unknown): void {
        this.emit({ jsonrpc: "2.0", id, result });
      }

      close(): void {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      }

      send(data: string, callback: (error?: Error) => void): void {
        const rpc = JSON.parse(data);
        if (
          state.failNextResponseSend &&
          (rpc.method === "approval.respond" || rpc.method === "clarify.respond")
        ) {
          state.failNextResponseSend = false;
          callback(new Error("response send failed"));
          return;
        }
        callback();
        const params = rpc.params ?? {};
        state.calls.push({
          method: rpc.method,
          params,
          socket: this.socketNumber,
        });
        queueMicrotask(() => {
          if (rpc.method === "runtime.describe") {
            this.respond(rpc.id, {
              ...runtime,
              instance_id: instanceFor(this.socketNumber),
              authority_epoch: authorityFor(this.socketNumber),
            });
            return;
          }
          if (rpc.method === "session.create") {
            this.respond(rpc.id, { session_id: state.nextSessionId ?? "session-a" });
            return;
          }
          if (rpc.method === "session.resume") {
            if (state.resumeError) {
              this.emit({
                jsonrpc: "2.0",
                id: rpc.id,
                error: state.resumeError,
              });
              return;
            }
            const admission = [...state.admissions.entries()].at(-1);
            const prompt = state.prompt
              ? {
                  kind: state.prompt.kind,
                  prompt_id: state.prompt.promptId,
                  execution_generation: state.prompt.generation ?? 1,
                  ...(state.prompt.kind === "approval"
                    ? {
                        command: "rm -rf /tmp/example",
                        choices: state.prompt.choices ?? ["once", "session", "always", "deny"],
                      }
                    : {
                        question: "Continue?",
                        choices: ["yes", "no"],
                        multi_select: false,
                      }),
                }
              : null;
            const pending =
              state.prompt && admission && state.restartStatus !== "terminal"
                ? {
                    input_id: admission[0],
                    admission_id: admission[1].admission,
                    status: state.restartStatus ?? "started",
                    sequence: 1,
                    execution_generation: state.restartStatus === "queued" ? null : 1,
                    ref: { profile_id: "/profile", session_id: "session-a" },
                    authority_epoch: admission[1].ownerEpoch,
                  }
                : null;
            this.respond(rpc.id, {
              session_id: "session-a",
              stored_session_id: "session-a",
              authority_epoch: authorityFor(this.socketNumber),
              execution_generation: 1,
              replay_epoch: "epoch-a",
              last_sequence: state.sequence,
              ...(state.resumePending
                ? { pending: state.resumePending, prompts: [] }
                : !state.omitResumeState &&
                  (pending && !state.missingRecoveryPending
                    ? {
                        pending: [pending, ...(state.duplicateRecoveryPending ? [pending] : [])],
                        prompts: state.restartStatus
                          ? []
                          : [prompt, ...(state.prompt?.duplicate ? [prompt] : [])],
                      }
                    : state.restartStatus ||
                        state.events.some(
                          (event) =>
                            event.type === "message.complete" &&
                            event.admission_id === admission?.[1].admission,
                        )
                      ? { pending: [], prompts: [] }
                      : {})),
            });
            const recoveredInputId = state.resumePending?.[0]?.input_id;
            const recovered =
              typeof recoveredInputId === "string"
                ? state.admissions.get(recoveredInputId)
                : undefined;
            if (state.resumePending?.length === 1 && recovered) {
              const complete = {
                type: "message.complete",
                seq: ++state.sequence,
                session_id: "session-a",
                replay_epoch: "epoch-a",
                authority_epoch: recovered.ownerEpoch,
                execution_generation: 1,
                admission_id: recovered.admission,
                payload: {
                  status: "complete",
                  outcome: recovered.outcome,
                  text: recovered.text,
                },
              };
              state.events.push(complete);
              queueMicrotask(() => this.event(complete));
            }
            if (state.dropTurnStream && this.socketNumber > 1) this.close();
            return;
          }
          if (rpc.method === "session.events.since") {
            if (state.replayMode === "epoch" || params.replay_epoch !== "epoch-a") {
              this.respond(rpc.id, {
                snapshot_required: true,
                truncated: false,
                replay_epoch: "epoch-a",
                last_sequence: state.sequence,
                events: [],
              });
              return;
            }
            let events = state.events.filter(
              (event) => Number(event.seq) > Number(params.last_sequence),
            );
            if (state.replayMode === "gap" && events.length > 0) {
              events = [{ ...events[0]!, seq: Number(events[0]!.seq) + 1 }, ...events.slice(1)];
            }
            this.respond(rpc.id, {
              snapshot_required: false,
              truncated: false,
              replay_epoch: "epoch-a",
              last_sequence: state.sequence,
              events,
            });
            for (const frame of events) queueMicrotask(() => this.event(frame));
            return;
          }
          if (rpc.method === "prompt.receipt") {
            if (state.receiptOverride === "unavailable") {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    error: { code: -32603, message: "receipt unavailable" },
                  }),
                }),
              );
              return;
            }
            const admission = String(params.admission_id);
            const existing = [...state.admissions.values()].find(
              (entry) => entry.admission === admission,
            )!;
            const restarted = state.restartStatus !== null;
            const status =
              state.receiptOverride ??
              (restarted
                ? state.restartStatus!
                : state.queueBeforeStart && state.prompt
                  ? "started"
                  : "terminal");
            this.respond(rpc.id, {
              admission_id: state.wrongRecoveryIdentity ? "foreign-admission" : admission,
              ref: {
                profile_id: "/profile",
                session_id: state.wrongRecoveryIdentity ? "foreign-session" : "session-a",
              },
              sequence: 1,
              status,
              outcome:
                status === "terminal"
                  ? restarted
                    ? state.restartOutcome
                    : existing.outcome
                  : null,
              authority_epoch: state.wrongRecoveryIdentity ? 3 : existing.ownerEpoch,
              execution_generation: state.wrongRecoveryIdentity
                ? 2
                : status === "queued" || (!restarted && existing.outcome === "cancelled")
                  ? null
                  : 1,
              ...(status === "terminal"
                ? {
                    result: {
                      final_response: restarted ? "recovered" : existing.text,
                      error: null,
                      messages: [{ role: "tool", content: "do not persist tool output" }],
                    },
                    usage: { input_tokens: 1, output_tokens: 1 },
                  }
                : {}),
            });
            return;
          }
          if (rpc.method === "image.attach_bytes") {
            const index = ++state.imageAttachCount;
            const reply = state.imageResponder?.(params, index) ?? {
              path: "/profile/cache/images/upload-1.png",
              mime: state.imageMime,
              bytes: state.imageBytes,
            };
            this.respond(rpc.id, {
              attached: true,
              path: reply.path,
              mime: reply.mime,
              ...(reply.bytes === null || reply.bytes === undefined ? {} : { bytes: reply.bytes }),
            });
            return;
          }
          if (rpc.method === "media.attach_bytes") {
            const index = ++state.mediaAttachCount;
            if (state.rejectMediaMethodNotFound) {
              this.emit({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32601, message: "Method not found: media.attach_bytes" },
              });
              return;
            }
            const reply = state.mediaResponder?.(params, index) ?? {
              path: `/profile/cache/media/upload-${index}.mp4`,
              mime: "video/mp4",
              kind: "video" as const,
              bytes:
                typeof params.content_base64 === "string"
                  ? Buffer.from(params.content_base64, "base64").length
                  : 4,
            };
            this.respond(rpc.id, {
              attached: true,
              path: reply.path,
              mime: reply.mime,
              ...(reply.kind === undefined ? {} : { kind: reply.kind }),
              ...(reply.bytes === null || reply.bytes === undefined ? {} : { bytes: reply.bytes }),
            });
            return;
          }
          if (rpc.method === "prompt.submit") {
            state.submissions.push(params);
            if (state.refuseSubmit) {
              this.emit({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32000, message: "permission_denied" },
              });
              return;
            }
            const inputId = String(params.input_id);
            const existing = state.admissions.get(inputId);
            if (existing) {
              this.respond(rpc.id, {
                admission_id: existing.admission,
                ref: { profile_id: "/profile", session_id: "session-a" },
                sequence: 1,
                status: "terminal",
                outcome: existing.outcome,
                authority_epoch: existing.ownerEpoch,
                execution_generation: existing.outcome === "cancelled" ? null : 1,
                ...(state.omitSubmitResult ? {} : { result: { final_response: existing.text } }),
              });
              return;
            }
            const admission = `admission-${state.admissions.size + 1}`;
            const visibleAdmission = state.wrongAdmission ? "foreign-admission" : admission;
            const outcome = state.nextOutcome;
            state.nextOutcome = "completed";
            const queued = outcome === "cancelled";
            const text = queued ? "" : admission === "admission-1" ? "hello" : "replayed";
            state.admissions.set(inputId, {
              admission,
              text,
              outcome,
              ownerEpoch: authorityFor(this.socketNumber),
            });
            const deltas = admission === "admission-1" ? ["hel", null, "lo"] : [text];
            const frames = (
              queued
                ? [
                    {
                      type: "message.complete",
                      payload: {
                        text: "",
                        content: "",
                        admission_id: admission,
                        outcome,
                      },
                    },
                  ]
                : [
                    {
                      type: "message.start",
                      payload: { role: "assistant", part_id: "part-1" },
                    },
                    ...(state.emitPluginEvents
                      ? [
                          {
                            type: "plugin.ivan_personal.media_updated",
                            payload: { media_id: "media-1" },
                          },
                        ]
                      : []),
                    ...deltas.map((delta) => ({
                      type: "message.delta",
                      payload: {
                        part_id: "part-1",
                        role: "assistant",
                        text: delta,
                      },
                    })),
                    ...(state.emitPluginEvents
                      ? [
                          {
                            type: "plugin.ivan_personal.media_updated",
                            payload: { media_id: "media-2" },
                          },
                        ]
                      : []),
                    {
                      type: "message.complete",
                      payload: {
                        part_id: "part-1",
                        role: "assistant",
                        status: outcome === "interrupted" ? "interrupted" : "complete",
                        outcome: outcome === "interrupted" ? "cancelled" : outcome,
                        text,
                      },
                    },
                  ]
            ).map((frame) => ({
              ...frame,
              seq: ++state.sequence,
              session_id: "session-a",
              replay_epoch: "epoch-a",
              authority_epoch: state.wrongEventAuthority ? 6 : authorityFor(this.socketNumber),
              ...(queued ? {} : { execution_generation: 1 }),
              admission_id: visibleAdmission,
            }));
            if (!state.dropTurnStream && !state.prompt) state.events.push(...frames);
            else if (!state.prompt) state.sequence -= frames.length;
            if (state.dropNextSubmit) {
              state.dropNextSubmit = false;
              this.close();
              return;
            }
            this.respond(rpc.id, {
              admission_id: admission,
              ref: { profile_id: "/profile", session_id: "session-a" },
              sequence: 1,
              status: queued || state.queueBeforeStart ? "queued" : "started",
              outcome: null,
              authority_epoch: authorityFor(this.socketNumber),
              execution_generation: queued || state.queueBeforeStart ? null : 1,
            });
            if (state.prompt) {
              state.sequence -= frames.length;
              if (state.queueBeforeStart) {
                const start = { ...frames[0]!, seq: ++state.sequence };
                state.events.push(start);
                this.event(start);
              }
              const prompt = {
                type: `${state.prompt.kind}.request`,
                seq: ++state.sequence,
                session_id: "session-a",
                replay_epoch: "epoch-a",
                authority_epoch: authorityFor(this.socketNumber),
                admission_id: admission,
                execution_generation: state.prompt.generation ?? 1,
                payload: {
                  kind: state.prompt.kind,
                  prompt_id: state.prompt.promptId,
                  execution_generation: state.prompt.generation ?? 1,
                  ...(state.prompt.kind === "approval"
                    ? {
                        command: "rm -rf /tmp/example",
                        choices: state.prompt.choices ?? ["once", "session", "always", "deny"],
                      }
                    : {
                        question: "Continue?",
                        choices: ["yes", "no"],
                        multi_select: false,
                      }),
                },
              };
              state.events.push(prompt);
              if (!state.dropTurnStream) this.event(prompt);
              return;
            }
            if (state.dropTurnStream) this.close();
            else if (state.splitTurnStream) {
              for (const frame of frames.slice(0, -1)) this.event(frame);
            } else if (outcome !== "completed") {
              state.finishTurn = () => {
                for (const frame of frames) this.event(frame);
              };
            } else for (const frame of frames) this.event(frame);
            return;
          }
          if (rpc.method === "prompt.resolve_unknown") {
            expect(params).toEqual({
              session_id: "session-a",
              admission_id: [...state.admissions.values()].at(-1)?.admission,
              execution_generation: 1,
            });
            state.restartStatus = "terminal";
            state.restartOutcome = "interrupted";
            if (state.dropNextCleanup) {
              state.dropNextCleanup = false;
              this.emit({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32000, message: "response lost" },
              });
              return;
            }
            this.respond(rpc.id, {
              admission_id: params.admission_id,
              ref: { profile_id: "/profile", session_id: "session-a" },
              sequence: 1,
              status: "terminal",
              outcome: "interrupted",
              authority_epoch: 4,
              execution_generation: 1,
            });
            return;
          }
          if (rpc.method === "approval.respond" || rpc.method === "clarify.respond") {
            const prompt = state.prompt;
            const expectedKeys = [
              "session_id",
              "execution_generation",
              "prompt_id",
              rpc.method === "approval.respond" ? "choice" : "answer",
            ].sort();
            if (
              JSON.stringify(Object.keys(params).sort()) !== JSON.stringify(expectedKeys) ||
              params.session_id !== "session-a" ||
              params.execution_generation !== (prompt?.generation ?? 1) ||
              (prompt && rpc.method !== `${prompt.kind}.respond`)
            ) {
              throw new Error(`Invalid canonical response params ${JSON.stringify(params)}`);
            }
            if (
              prompt?.kind === "approval" &&
              !(prompt.choices ?? ["once", "session", "always", "deny"]).includes(params.choice)
            ) {
              throw new Error("Hermes approval choice was not offered");
            }
            if (state.dropNextResponse) {
              state.dropNextResponse = false;
              this.close();
              return;
            }
            if (prompt) state.promptAnswers.push(params);
            const admissionId = [...state.admissions.values()].at(-1)!.admission;
            state.prompt = null;
            this.respond(rpc.id, {
              status: prompt ? "resolved" : "already_resolved",
              prompt_id: params.prompt_id,
            });
            if (prompt) {
              const settled = {
                type: `${prompt.kind}.settled`,
                seq: ++state.sequence,
                session_id: "session-a",
                replay_epoch: "epoch-a",
                authority_epoch: authorityFor(this.socketNumber),
                admission_id: admissionId,
                execution_generation: 1,
                payload: {
                  prompt_id: prompt.promptId,
                  execution_generation: 1,
                },
              };
              const complete = {
                type: "message.complete",
                seq: ++state.sequence,
                session_id: "session-a",
                replay_epoch: "epoch-a",
                authority_epoch: authorityFor(this.socketNumber),
                admission_id: admissionId,
                execution_generation: 1,
                payload: {
                  status: "complete",
                  outcome: "completed",
                  text: "answered",
                },
              };
              state.events.push(settled, complete);
              if (prompt.promptId === "approval-4") {
                state.finishTurn = () => {
                  this.event(settled);
                  this.event(complete);
                };
              } else {
                this.event(settled);
                this.event(complete);
              }
            }
            return;
          }
          if (rpc.method === "session.interrupt") {
            if (state.restartStatus === "started") {
              if (state.interruptsBeforeSettlement > 0) {
                state.interruptsBeforeSettlement -= 1;
              } else {
                state.restartStatus = "terminal";
                state.restartOutcome = "interrupted";
              }
              if (state.dropNextCleanup) {
                state.dropNextCleanup = false;
                this.emit({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  error: { code: -32000, message: "response lost" },
                });
                return;
              }
            }
            this.respond(rpc.id, {
              ref: {
                profile_id: state.interruptAck.profileId ?? "/profile",
                session_id: state.interruptAck.sessionId ?? "session-a",
              },
              instance_id: state.interruptAck.instanceId ?? instanceFor(this.socketNumber),
              authority_epoch: state.interruptAck.authorityEpoch ?? authorityFor(this.socketNumber),
              execution_generation: state.interruptAck.executionGeneration ?? 1,
              execution_state: "running",
              revision: 0,
            });
            return;
          }
          throw new Error(`Unexpected RPC ${rpc.method}`);
        });
      }
    }
    socketMock.current = MockWebSocket as never;
    return state;
  };

  const configure = (directory: string) => {
    const settings = decodeHermesSettings({
      enabled: true,
      endpoint: "ws://hermes.test/api/ws",
      profileId: "/profile",
      principalId: "uid:1000",
      pluginsEnabled: false,
    });
    process.env.HERMES_SESSION_TOKEN = "secret";
    process.env.HERMES_GATEWAY_URL = settings.endpoint;
    process.env.HERMES_STATE_DIR = NodePath.join(directory, "state");
    process.env.HERMES_ALLOW_CLEARTEXT = "1";
    cleanups.push(() => {
      delete process.env.HERMES_SESSION_TOKEN;
      delete process.env.HERMES_GATEWAY_URL;
      delete process.env.HERMES_STATE_DIR;
      delete process.env.HERMES_ALLOW_CLEARTEXT;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ticket: "ticket-a" })),
    );
    NodeFS.mkdirSync(NodePath.join(directory, "work"), { recursive: true });
    return settings;
  };

  const turnInput = (
    providerThread: OrchestrationV2ProviderThread,
    cwd: string,
    run: number,
    text: string,
  ): ProviderAdapter.ProviderAdapterTurnInput => ({
    appThread: {} as never,
    threadId,
    runId: RunId.make(`run-${run}`),
    runOrdinal: run,
    providerTurnOrdinal: run,
    attemptId: RunAttemptId.make(`attempt-${run}`),
    rootNodeId: NodeId.make(`node-${run}`),
    providerThread,
    message: {
      messageId: MessageId.make(`message-${run}`),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      cwd,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
  });

  const runSelectionTurn = (
    selection: ProviderAdapter.ProviderAdapterTurnInput["modelSelection"],
    restartBeforeStart = false,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-mutation-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-mutation"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const transition = yield* adapter.planSelectionTransition({
          current: modelSelection,
          target: selection,
          sessionCapabilities: yield* adapter.getCapabilities(),
        });
        if (restartBeforeStart) {
          state.restartStatus = "unknown";
          state.sockets.at(-1)!.close();
        }
        const input = turnInput(providerThread, cwd, 1, "use the requested model selection");
        const result = yield* Effect.result(
          opened.startTurn({ ...input, modelSelection: selection }),
        );
        return { state, result, transition };
      }),
    );

  it.live("refuses a new turn on a changed Gateway before touching a session", () =>
    Effect.gen(function* () {
      const { state, result } = yield* runSelectionTurn(modelSelection, true);
      expect(result._tag).toBe("Failure");
      expect(state.calls.filter(({ socket }) => socket > 1).map(({ method }) => method)).toEqual([
        "runtime.describe",
      ]);
      expect(state.submissions).toEqual([]);
    }).pipe(Effect.timeout("10 seconds")),
  );

  const runD6Turn = (
    state: ReturnType<typeof installSocket>,
    beforeStart?: (original: ReturnType<HermesSessionStore["reserveTextTurn"]> | null) => void,
    reserve = true,
    image?: {
      readonly attachmentId: string;
      readonly filename: string;
      readonly mime: "image/png";
      readonly contentBase64: string;
    },
  ) =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-d6-"));
      cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
      const settings = configure(directory);
      const cwd = NodePath.join(directory, "work");
      const path = NodePath.join(directory, "state", "sessions.sqlite3");
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      const identity = {
        threadId,
        profileId: "/profile",
        instanceId: "instance-a",
        principalId: "uid:1000",
        authorityEpoch: 4,
      };
      const reservationStore = new HermesSessionStore(path);
      const original = (() => {
        try {
          const reservation = reservationStore.reserve(identity);
          reservationStore.bind(threadId, reservation.requestId, "session-a");
          return reserve
            ? reservationStore.reserveTextTurn({
                ...identity,
                sessionId: "session-a",
                runId: RunId.make("run-1"),
                attemptId: RunAttemptId.make("attempt-1"),
                text: "exact journal-only input",
                ...(image ? { image } : {}),
              })
            : null;
        } finally {
          reservationStore.close();
        }
      })();

      const adapter = makeHermesAdapterV2({
        instanceId,
        settings,
        enableTextTurns: true,
      });
      const opened = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-g2"),
        modelSelection,
        runtimePolicy: {
          cwd,
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
      const providerThread = yield* opened.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: {
          cwd,
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
      const terminalQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      yield* Stream.runForEach(opened.events, (event) =>
        Effect.gen(function* () {
          observed.push(event);
          yield* Queue.offer(terminalQueue, event);
        }),
      ).pipe(Effect.forkScoped);
      beforeStart?.(original);
      yield* opened
        .startTurn({
          ...turnInput(providerThread, cwd, 1, original?.text ?? "missing reservation"),
          resume: true,
        })
        .pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (state.receiptOverride !== "unavailable" || !original) return;
              const store = new HermesSessionStore(path);
              try {
                expect(store.getTextTurnReceipt(original.input_id)).toBeNull();
              } finally {
                store.close();
              }
            }),
          ),
        );
      let terminal: ProviderAdapter.ProviderAdapterEvent;
      while (true) {
        const event = yield* Queue.take(terminalQueue);
        if (event.type === "turn.terminal") {
          terminal = event;
          break;
        }
      }
      const receiptStore = new HermesSessionStore(path);
      const receipt = original ? receiptStore.getTextTurnReceipt(original.input_id) : null;
      receiptStore.close();
      return { directory, original, observed, receipt, terminal };
    });

  it.live("D6 leaves the receipt uncommitted when the terminal result lookup fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const error = yield* Effect.flip(
          runD6Turn(state, (reserved) => {
            state.admissions.set(reserved!.input_id, {
              admission: "admission-pending",
              text: "joined",
              outcome: "completed",
              ownerEpoch: 4,
            });
            state.resumePending = [];
            state.omitSubmitResult = true;
            state.receiptOverride = "unavailable";
          }),
        );
        expect(error).toMatchObject({ _tag: "ProviderAdapterProtocolError" });
        expect(state.submissions).toHaveLength(1);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("D6 fetches the result when an exact submit returns only terminal metadata", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const { directory, original, observed, terminal } = yield* runD6Turn(state, (reserved) => {
          state.admissions.set(reserved!.input_id, {
            admission: "admission-pending",
            text: "joined",
            outcome: "completed",
            ownerEpoch: 4,
          });
          state.resumePending = [];
          state.omitSubmitResult = true;
        });

        expect(terminal).toMatchObject({
          type: "turn.terminal",
          status: "completed",
        });
        expect(observed).toContainEqual(
          expect.objectContaining({
            type: "message.updated",
            message: expect.objectContaining({
              text: "joined",
              streaming: false,
            }),
          }),
        );
        expect(state.submissions).toHaveLength(1);
        expect(state.calls.filter((call) => call.method === "prompt.receipt")).toEqual([
          expect.objectContaining({
            params: {
              session_id: "session-a",
              admission_id: "admission-pending",
              include_result: true,
            },
          }),
        ]);
        const db = new NodeSqlite.DatabaseSync(
          NodePath.join(directory, "state", "sessions.sqlite3"),
          {
            readOnly: true,
          },
        );
        try {
          const row = db
            .prepare("SELECT receipt_json FROM hermes_text_receipts WHERE input_id = ?")
            .get(original!.input_id);
          expect(JSON.parse(String(row?.receipt_json)).result).toEqual({
            final_response: "joined",
          });
        } finally {
          db.close();
        }
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  const d6Pending = (original: ReturnType<HermesSessionStore["reserveTextTurn"]>) => ({
    input_id: original.input_id,
    admission_id: "admission-pending",
    status: "started",
    outcome: null,
    sequence: 1,
    execution_generation: 1,
    ref: { profile_id: "/profile", session_id: "session-a" },
    authority_epoch: 4,
  });

  it.live("D6 submits the exact stored payload once after a journal-only reservation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const { original, receipt, terminal } = yield* runD6Turn(state, () => {
          state.resumePending = [];
        });
        expect(terminal.status).toBe("completed");
        expect(state.submissions).toEqual([
          {
            session_id: "session-a",
            input_id: original!.input_id,
            text: "exact journal-only input",
          },
        ]);
        expect(receipt).toMatchObject({ status: "terminal" });
      }),
    ),
  );

  it.live("D6 does not repeat an ambiguous exact submit failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const error = yield* Effect.flip(
          runD6Turn(state, () => {
            state.resumePending = [];
            state.refuseSubmit = true;
          }),
        );
        expect(error).toMatchObject({ _tag: "ProviderAdapterProtocolError" });
        expect(state.submissions).toHaveLength(1);
      }),
    ),
  );

  it.live.each([{ phase: "before" }, { phase: "after" }] as const)(
    "D6 does not repeat submit when receipt journaling fails $phase the response commit",
    ({ phase }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const state = installSocket();
          const recordReceipt = HermesSessionStore.prototype.recordTextTurnReceipt;
          vi.spyOn(HermesSessionStore.prototype, "recordTextTurnReceipt").mockImplementationOnce(
            function (this: HermesSessionStore, ...args) {
              if (phase === "after") Reflect.apply(recordReceipt, this, args);
              throw new Error(`receipt journal failed ${phase} commit`);
            },
          );

          const error = yield* Effect.flip(
            runD6Turn(state, () => {
              state.resumePending = [];
            }),
          );

          expect(error).toMatchObject({
            detail: "Hermes returned an invalid or foreign turn receipt",
          });
          expect(state.submissions).toHaveLength(1);
          expect(state.calls.filter((call) => call.method === "prompt.submit")).toHaveLength(1);
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("D6 adopts an exact canonical pending admission without submitting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const { receipt, terminal } = yield* runD6Turn(state, (reserved) => {
          state.admissions.set(reserved!.input_id, {
            admission: "admission-pending",
            text: "joined",
            outcome: "completed",
            ownerEpoch: 4,
          });
          state.resumePending = [d6Pending(reserved!)];
        });
        expect(terminal.status).toBe("completed");
        expect(state.submissions).toEqual([]);
        expect(receipt).toMatchObject({
          status: "terminal",

          admission_id: "admission-pending",
        });
      }),
    ),
  );

  it.live("D6 rejects resume without the original reservation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const error = yield* Effect.flip(runD6Turn(state, undefined, false));
        expect(error).toMatchObject({
          detail: "Hermes resume does not match the original run",
        });
        expect(state.submissions).toEqual([]);
      }),
    ),
  );

  it.live("D6 rejects journal-only recovery under a different authority", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const error = yield* Effect.flip(
          runD6Turn(state, () => {
            state.resumePending = [];
            state.setCurrentAuthority();
          }),
        );
        expect(error).toMatchObject({
          detail: "Hermes resume requires the same Gateway authority",
        });
        expect(state.submissions).toEqual([]);
      }),
    ),
  );

  it.live("D6 refuses recovery when the configured principal changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-owner-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const runtimePolicy = {
          cwd: NodePath.join(directory, "work"),
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const sessionInput = {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-owner"),
          modelSelection,
          runtimePolicy,
        };
        const open = (principalId: string) =>
          makeHermesAdapterV2({
            instanceId,
            settings: decodeHermesSettings({ ...settings, principalId }),
            enableTextTurns: true,
          }).openSession(sessionInput);
        const original = yield* open("uid:1000");
        const providerThread = yield* original.ensureThread(sessionInput);
        const checkpoint = state.calls.length;

        const changed = yield* open("uid:1001");
        expect(yield* Effect.flip(changed.resumeThread({ providerThread }))).toMatchObject({
          detail: "Hermes runtime identity changed; recovery must fence this session",
        });
        expect(
          yield* Effect.flip(
            changed.startTurn({
              ...turnInput(providerThread, runtimePolicy.cwd, 1, "must not be replayed"),
              resume: true,
            }),
          ),
        ).toMatchObject({
          detail: "Hermes turn does not match the durable pinned identity",
        });
        expect(state.calls.slice(checkpoint).map(({ method }) => method)).toEqual([
          "runtime.describe",
          "runtime.describe",
        ]);
      }),
    ),
  );

  it.live("D6 rejects an ambiguous pending join without submitting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const error = yield* Effect.flip(
          runD6Turn(state, (original) => {
            const pending = d6Pending(original!);
            state.resumePending = [pending, pending];
          }),
        );
        expect(error).toMatchObject({
          detail: "Hermes resume admission is ambiguous; refusing to resubmit",
        });
        expect(state.submissions).toEqual([]);
      }),
    ),
  );
  it.live("projects live output and recovers replay before one exact retry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g2-live-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = { ...configure(directory), pluginsEnabled: true };
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g2"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const terminalQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) =>
          Effect.gen(function* () {
            observed.push(event);
            yield* Queue.offer(terminalQueue, event);
          }),
        ).pipe(Effect.forkScoped);
        const takeTerminal = Effect.fnUntraced(function* () {
          while (true) {
            const event = yield* Queue.take(terminalQueue);
            if (event.type === "turn.terminal") return event;
          }
        });

        state.emitPluginEvents = true;
        const first = turnInput(providerThread, cwd, 1, "first exact input");
        yield* opened.startTurn(first);
        const firstTerminal = yield* takeTerminal();
        expect(firstTerminal.status).toBe("completed");
        state.emitPluginEvents = false;
        settings.pluginsEnabled = false;
        expect(
          observed.filter(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "plugin_event",
          ),
        ).toHaveLength(2);
        expect(state.calls.filter((call) => call.method === "session.events.since")).toHaveLength(
          0,
        );

        state.dropNextSubmit = true;
        const second = turnInput(providerThread, cwd, 2, "second exact input");
        yield* opened.startTurn(second);
        const secondTerminal = yield* takeTerminal();
        expect(secondTerminal.status).toBe("completed");
        yield* opened.startTurn(second);
        expect(state.submissions).toHaveLength(3);
        expect(state.submissions[2]).toEqual(state.submissions[1]);
        const recoveryCalls = state.calls
          .filter((call) => call.socket === 2)
          .map((call) => call.method);
        expect(recoveryCalls.slice(0, 4)).toEqual([
          "runtime.describe",
          "session.events.since",
          "session.resume",
          "prompt.submit",
        ]);

        const messages = observed.filter((event) => event.type === "message.updated");
        expect(messages.map((event) => event.message.text)).toEqual([
          "hel",
          "hello",
          "hello",
          "replayed",
        ]);
        expect(messages.filter((event) => !event.message.streaming)).toHaveLength(2);
        expect(new Set(messages.map((event) => event.message.id)).size).toBe(2);
        expect(observed.filter((event) => event.type === "turn.terminal")).toHaveLength(2);
        const terminals = observed.filter((event) => event.type === "turn.terminal");
        expect(terminals.every((event) => event.status === "completed")).toBe(true);

        state.nextOutcome = "interrupted";
        yield* opened.startTurn(turnInput(providerThread, cwd, 3, "interrupted input"));
        const takeRunning = Effect.fnUntraced(function* () {
          while (true) {
            const event = yield* Queue.take(terminalQueue);
            if (event.type === "provider_turn.updated" && event.providerTurn.status === "running") {
              return event.providerTurn.id;
            }
          }
        });
        const providerTurnId = yield* takeRunning();
        yield* Effect.flip(
          opened.interruptTurn({
            providerThread: {
              ...providerThread,
              nativeThreadRef: {
                ...providerThread.nativeThreadRef!,
                nativeId: "foreign-session",
              },
            },
            providerTurnId,
          }),
        );
        yield* Effect.flip(
          opened.interruptTurn({
            providerThread,
            providerTurnId,
            requestRuntimeRestart: true,
          }),
        );
        const wrongTurn = yield* Effect.flip(
          opened.interruptTurn({
            providerThread,
            providerTurnId: ProviderTurnId.make("other-turn"),
          }),
        );
        expect(wrongTurn).toMatchObject({
          detail: "Hermes interrupt does not match an active turn",
        });
        expect(state.calls.filter((call) => call.method === "session.interrupt")).toHaveLength(0);

        const wrongAcks = [
          { sessionId: "foreign-session" },
          { profileId: "/foreign-profile" },
          { instanceId: "instance-b" },
          { authorityEpoch: 5 },
          { executionGeneration: 2 },
        ];
        for (const wrongAck of wrongAcks) {
          state.interruptAck = wrongAck;
          const result = yield* Effect.result(
            opened.interruptTurn({ providerThread, providerTurnId }),
          );
          expect(result, JSON.stringify(wrongAck)).toMatchObject({
            _tag: "Failure",
          });
        }
        state.interruptAck = {};
        yield* opened.interruptTurn({ providerThread, providerTurnId });
        const stopCalls = state.calls.filter((call) => call.method === "session.interrupt");
        expect(stopCalls).toHaveLength(wrongAcks.length + 1);
        expect(stopCalls.slice(-1)).toEqual([
          {
            method: "session.interrupt",
            params: { session_id: "session-a", execution_generation: 1 },
            socket: state.calls.filter((call) => call.method === "prompt.submit").at(-1)?.socket,
          },
        ]);
        expect(observed.filter((event) => event.type === "turn.terminal")).toHaveLength(2);
        state.finishTurn!();
        const interrupted = yield* takeTerminal();
        expect(interrupted).toMatchObject({
          status: "cancelled",
          threadDisposition: "reusable",
        });
        yield* Effect.flip(opened.interruptTurn({ providerThread, providerTurnId }));

        state.nextOutcome = "cancelled";
        const beforeQueued = observed.filter((event) => event.type === "message.updated").length;
        yield* opened.startTurn(turnInput(providerThread, cwd, 4, "cancelled before claim"));
        const queuedTurnId = yield* takeRunning();
        const queuedStop = yield* Effect.flip(
          opened.interruptTurn({
            providerThread,
            providerTurnId: queuedTurnId,
          }),
        );
        expect(queuedStop).toMatchObject({
          detail: "Hermes interrupt requires a verified started receipt",
        });
        expect(state.calls.filter((call) => call.method === "session.interrupt")).toHaveLength(
          wrongAcks.length + 1,
        );
        state.finishTurn!();
        expect(yield* takeTerminal()).toMatchObject({
          status: "cancelled",
          threadDisposition: "reusable",
        });
        expect(observed.filter((event) => event.type === "message.updated")).toHaveLength(
          beforeQueued,
        );

        state.splitTurnStream = true;
        const beforeReplay = state.calls.filter(
          (call) => call.method === "session.events.since",
        ).length;
        const beforeSubmit = state.submissions.length;
        const midTurn = turnInput(providerThread, cwd, 5, "disconnect after admission");
        yield* opened.startTurn(midTurn);
        let streamed: Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }>;
        while (true) {
          const event = yield* Queue.take(terminalQueue);
          if (event.type === "message.updated" && event.message.streaming) {
            streamed = event;
            break;
          }
        }
        state.sockets.at(-1)!.close();
        expect(yield* takeTerminal()).toMatchObject({ status: "completed" });
        expect(state.submissions).toHaveLength(beforeSubmit + 1);
        expect(state.calls.filter((call) => call.method === "session.events.since")).toHaveLength(
          beforeReplay + 1,
        );
        const recoveredMessages = observed.filter(
          (event) => event.type === "message.updated" && event.message.id === streamed.message.id,
        );
        expect(recoveredMessages).toEqual([
          streamed,
          expect.objectContaining({
            message: expect.objectContaining({
              text: "replayed",
              streaming: false,
            }),
          }),
        ]);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live.each([
    { fault: "foreign admission" },
    { fault: "wrong event authority" },
    { fault: "repeated disconnect" },
  ] as const)("fails closed on $fault without projecting text or resubmitting", ({ fault }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g2-identity-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        state.wrongAdmission = fault === "foreign admission";
        state.wrongEventAuthority = fault === "wrong event authority";
        state.dropTurnStream = fault === "repeated disconnect";
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-identity"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        yield* Stream.runForEach(opened.events, (event) =>
          Effect.gen(function* () {
            observed.push(event);
            yield* Queue.offer(events, event);
          }),
        ).pipe(Effect.forkScoped);
        yield* opened.startTurn(turnInput(providerThread, cwd, 1, "do not replace admission"));
        let terminal:
          | Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
          | undefined;
        while (!terminal) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") terminal = event;
        }
        expect(terminal.status).toBe("failed");
        expect(terminal.threadDisposition).toBe("broken");
        const repeat = yield* Effect.flip(
          opened.startTurn(turnInput(providerThread, cwd, 1, "do not replace admission")),
        );
        expect(repeat).toMatchObject({
          detail: "Unfinished Hermes turn recovery requires the existing run",
        });
        const next = yield* Effect.flip(
          opened.startTurn(turnInput(providerThread, cwd, 2, "do not admit more work")),
        );
        expect(next).toMatchObject({
          detail: "Could not reserve exact Hermes turn input",
        });
        expect(observed.filter((event) => event.type === "message.updated")).toHaveLength(0);
        expect(state.submissions).toHaveLength(1);
        expect(state.calls.filter((call) => call.method === "session.events.since")).toHaveLength(
          state.dropTurnStream ? 1 : 0,
        );
        expect(state.sockets).toHaveLength(
          state.dropTurnStream ? (state.emitPluginEvents ? 3 : 2) : 1,
        );
      }),
    ),
  );

  it.live("does not journal a submit receipt that contradicts replay identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hermes-g2-replay-receipt-"),
        );
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        state.wrongAdmission = true;
        state.dropNextSubmit = true;
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-replay-receipt"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });

        const error = yield* Effect.flip(
          opened.startTurn(turnInput(providerThread, cwd, 1, "never journal a foreign retry")),
        );

        expect(error).toMatchObject({
          detail: "Hermes receipt does not match the replayed turn",
        });
        expect(state.submissions).toHaveLength(2);
        const store = new HermesSessionStore(NodePath.join(directory, "state", "sessions.sqlite3"));
        expect(store.getTextTurnReceipt(String(state.submissions[0]!.input_id))).toBeNull();
        store.close();
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live.each([
    { mode: "gap" },
    { mode: "epoch" },
    { mode: "authority" },
    { mode: "refusal" },
    { mode: "disabled" },
  ] as const)("does not repeat or bypass a $mode failure", ({ mode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `hermes-g2-${mode}-`));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        state.dropNextSubmit = mode === "gap" || mode === "epoch" || mode === "authority";
        if (mode === "gap" || mode === "epoch" || mode === "authority") state.replayMode = mode;
        state.refuseSubmit = mode === "refusal";
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: mode !== "disabled",
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`provider-session-${mode}`),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const error = yield* Effect.flip(
          opened.startTurn(turnInput(providerThread, cwd, 1, "never execute twice")),
        );
        expect(error._tag).toBe("ProviderAdapterProtocolError");
        expect(state.submissions).toHaveLength(mode === "disabled" ? 0 : 1);
        if (mode === "disabled") {
          expect(error.message).toContain("Hermes turns are unavailable");
        } else {
          expect(state.calls.at(-1)?.method).toBe(
            mode === "refusal"
              ? "prompt.submit"
              : mode === "authority"
                ? "runtime.describe"
                : "session.events.since",
          );
        }
      }),
    ),
  );

  it.live("answers same-authority approval and clarification once across reconnect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-controls-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) =>
          Effect.gen(function* () {
            observed.push(event);
            yield* Queue.offer(events, event);
          }),
        ).pipe(Effect.forkScoped);
        const next = (type: ProviderAdapter.ProviderAdapterEvent["type"]) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(events);
              if (event.type === "turn.terminal" && event.status === "failed") {
                throw new Error(JSON.stringify(event.failure));
              }
              if (event.type === type) return event;
            }
          });

        state.prompt = { kind: "approval", promptId: "approval-1" };
        yield* opened.startTurn(turnInput(providerThread, cwd, 1, "needs approval"));
        const approval = yield* next("runtime_request.updated");
        if (approval.type !== "runtime_request.updated") throw new Error("unreachable");
        expect(approval.runtimeRequest.status).toBe("pending");
        expect(approval.runtimeRequest.kind).toBe("command");
        const approvalCard = observed.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "approval_request" &&
            event.turnItem.requestId === approval.runtimeRequest.id,
        );
        expect(approvalCard).toMatchObject({
          turnItem: {
            prompt: "rm -rf /tmp/example",
            options: [
              { decision: "accept", label: "once" },
              { decision: "acceptForSession", label: "session" },
              { decision: "acceptAlways", label: "always" },
              { decision: "decline", label: "deny" },
            ],
          },
        });
        state.sockets.at(-1)!.close();
        yield* Effect.promise(() =>
          expect
            .poll(() => state.calls.filter((call) => call.method === "session.resume").length)
            .toBe(2),
        );
        yield* opened.respondToRuntimeRequest({
          requestId: approval.runtimeRequest.id,
          decision: "acceptForSession",
        });
        yield* next("turn.terminal");
        expect(state.promptAnswers).toEqual([
          {
            session_id: "session-a",
            prompt_id: "approval-1",
            choice: "session",
            execution_generation: 1,
          },
        ]);
        yield* opened.respondToRuntimeRequest({
          requestId: approval.runtimeRequest.id,
          decision: "acceptForSession",
        });
        expect(state.promptAnswers).toHaveLength(1);
        expect(
          observed.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
        ).toHaveLength(1);

        state.prompt = { kind: "clarify", promptId: "clarify-1" };
        yield* opened.startTurn(turnInput(providerThread, cwd, 2, "needs clarification"));
        const clarification = yield* next("runtime_request.updated");
        if (clarification.type !== "runtime_request.updated") throw new Error("unreachable");
        expect(clarification.runtimeRequest.kind).toBe("user_input");
        const clarificationCard = observed.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.requestId === clarification.runtimeRequest.id,
        );
        expect(clarificationCard).toMatchObject({
          turnItem: {
            questions: [
              {
                id: "clarify-1",
                question: "Continue?",
                options: [
                  { label: "yes", description: "yes" },
                  { label: "no", description: "no" },
                ],
              },
            ],
          },
        });
        yield* opened.respondToRuntimeRequest({
          requestId: clarification.runtimeRequest.id,
          answers: { "clarify-1": "yes" },
        });
        yield* next("turn.terminal");
        expect(state.promptAnswers[1]).toEqual({
          session_id: "session-a",
          prompt_id: "clarify-1",
          answer: "yes",
          execution_generation: 1,
        });

        state.prompt = {
          kind: "approval",
          promptId: "approval-2",
          choices: ["deny"],
        };
        yield* opened.startTurn(turnInput(providerThread, cwd, 3, "needs denial"));
        const denial = yield* next("runtime_request.updated");
        if (denial.type !== "runtime_request.updated") throw new Error("unreachable");
        yield* Effect.flip(
          opened.respondToRuntimeRequest({
            requestId: denial.runtimeRequest.id,
            decision: "accept",
          }),
        );
        expect(state.promptAnswers).toHaveLength(2);
        yield* opened.respondToRuntimeRequest({
          requestId: denial.runtimeRequest.id,
          decision: "decline",
        });
        yield* next("turn.terminal");
        expect(state.promptAnswers[2]).toEqual({
          session_id: "session-a",
          prompt_id: "approval-2",
          choice: "deny",
          execution_generation: 1,
        });

        state.prompt = {
          kind: "approval",
          promptId: "approval-3",
          choices: ["deny"],
        };
        yield* opened.startTurn(turnInput(providerThread, cwd, 4, "uncertain response"));
        const uncertain = yield* next("runtime_request.updated");
        if (uncertain.type !== "runtime_request.updated") throw new Error("unreachable");
        state.dropNextResponse = true;
        yield* Effect.flip(
          opened.respondToRuntimeRequest({
            requestId: uncertain.runtimeRequest.id,
            decision: "decline",
          }),
        );
        expect(state.calls.filter((call) => call.method === "approval.respond")).toHaveLength(3);
        expect(state.promptAnswers).toHaveLength(3);
        yield* Effect.promise(() =>
          expect
            .poll(() =>
              observed.some(
                (event) =>
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.id === uncertain.runtimeRequest.id &&
                  event.runtimeRequest.responseCapability.type === "not_resumable",
              ),
            )
            .toBe(true),
        );
        yield* Effect.promise(() =>
          expect
            .poll(
              () =>
                observed.filter(
                  (event) =>
                    event.type === "runtime_request.updated" &&
                    event.runtimeRequest.id === uncertain.runtimeRequest.id &&
                    event.runtimeRequest.status === "pending" &&
                    event.runtimeRequest.responseCapability.type === "live",
                ).length,
            )
            .toBe(2),
        );
        yield* opened.respondToRuntimeRequest({
          requestId: uncertain.runtimeRequest.id,
          decision: "decline",
        });
        yield* next("turn.terminal");
        expect(state.promptAnswers[3]).toMatchObject({
          prompt_id: "approval-3",
          choice: "deny",
        });

        state.prompt = {
          kind: "approval",
          promptId: "approval-4",
          choices: ["deny"],
        };
        yield* opened.startTurn(turnInput(providerThread, cwd, 5, "settlement failure"));
        let settlement:
          | Extract<ProviderAdapter.ProviderAdapterEvent, { type: "runtime_request.updated" }>
          | undefined;
        while (!settlement) {
          const event = yield* next("runtime_request.updated");
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.nativeRequestRef?.nativeId === "approval-4"
          ) {
            settlement = event;
          }
        }
        vi.spyOn(HermesSessionStore.prototype, "settleTextTurnInteraction").mockImplementationOnce(
          () => {
            throw new Error("journal unavailable");
          },
        );
        const settlementError = yield* Effect.flip(
          opened.respondToRuntimeRequest({
            requestId: settlement.runtimeRequest.id,
            decision: "decline",
          }),
        );
        expect(settlementError.message).toContain("Hermes response outcome is uncertain");
        expect(
          observed.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.id === settlement.runtimeRequest.id &&
              event.runtimeRequest.status === "resolved",
          ),
        ).toBe(false);
        yield* Effect.promise(() =>
          expect
            .poll(() =>
              observed.some(
                (event) =>
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.id === settlement.runtimeRequest.id &&
                  event.runtimeRequest.responseCapability.type === "not_resumable",
              ),
            )
            .toBe(true),
        );

        // The gateway completed while disconnected. Canonical pending no longer contains the turn.
        state.sockets.at(-1)!.close();
        expect(yield* next("turn.terminal")).toMatchObject({
          status: "completed",
          threadDisposition: "reusable",
        });
        expect(
          state.calls.filter((call) => call.method === "prompt.receipt").at(-1)?.params,
        ).toMatchObject({
          session_id: "session-a",
          admission_id: "admission-5",
        });
        expect(state.submissions).toHaveLength(5);
        expect(
          state.calls.filter(
            (call) => call.method === "approval.respond" && call.params.prompt_id === "approval-4",
          ),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live.each(["approval", "clarify"] as const)(
    "does not attribute an already closed %s to this caller",
    (kind) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-closed-"));
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
          });
          const runtimePolicy = {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          } as const;
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-g3-closed"),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
            Effect.forkScoped,
          );
          const nextRequest = Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(events);
              if (event.type === "runtime_request.updated") return event.runtimeRequest;
            }
          });
          state.prompt = { kind, promptId: "closed-by-another-viewer" };
          yield* opened.startTurn(turnInput(providerThread, cwd, 1, "await answer"));
          const prompt = yield* nextRequest;
          state.prompt = null; // Hermes has already closed the prompt, but T3 has not seen that yet.
          yield* opened.respondToRuntimeRequest(
            kind === "approval"
              ? { requestId: prompt.id, decision: "accept" }
              : {
                  requestId: prompt.id,
                  answers: { "closed-by-another-viewer": "yes" },
                },
          );
          const closed = yield* nextRequest;
          expect(closed).toMatchObject({
            id: prompt.id,
            status: "resolved",
            responseCapability: { type: "not_resumable" },
          });
          expect(closed).not.toHaveProperty("decision");
          if (kind === "clarify") expect(closed).toHaveProperty("answers", {});
          expect(state.promptAnswers).toHaveLength(0);
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  const approvalSnapshots = [
    "complete",
    "omitted",
    "duplicate",
    "terminal",
    "unknown",
    "wrong-input",
    "missing-input",
  ] as const;

  it.live.each(approvalSnapshots)(
    "recovers a started approval only from a valid snapshot (%s)",
    (snapshot) =>
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-restart-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const runtimePolicy = {
          cwd,
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        let originalInput!: ProviderAdapter.ProviderAdapterTurnInput;
        let previousSession!: ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"];
        let originalRequestId: OrchestrationV2RuntimeRequest["id"] | null = null;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const adapter = makeHermesAdapterV2({
              instanceId,
              settings,
              enableTextTurns: true,
            });
            const opened = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-g3-restart"),
              modelSelection,
              runtimePolicy,
            });
            previousSession = opened.providerSession;
            const providerThread = yield* opened.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
              Effect.forkScoped,
            );
            state.prompt = { kind: "approval", promptId: "restart-approval" };
            originalInput = turnInput(providerThread, cwd, 1, "keep the original run");
            yield* opened.startTurn(originalInput);
            while (!originalRequestId) {
              const event = yield* Queue.take(events);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                expect(event.runtimeRequest.nativeRequestRef?.nativeId).toBe("restart-approval");
                originalRequestId = event.runtimeRequest.id;
              }
            }
          }),
        );

        const stored = new HermesSessionStore(
          NodePath.join(directory, "state", "sessions.sqlite3"),
        );
        const receipt = stored.getTextTurnReceipt(String(state.submissions[0]!.input_id));
        stored.close();
        expect(receipt).toMatchObject({
          admission_id: "admission-1",
          status: "started",
          execution_generation: 1,
          authority_epoch: 4,
        });
        expect(state.submissions).toHaveLength(1);
        expect(
          state.calls.filter((call) =>
            [
              "approval.respond",
              "clarify.respond",
              "session.interrupt",
              "prompt.resolve_unknown",
            ].includes(call.method),
          ),
        ).toHaveLength(0);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const adapter = makeHermesAdapterV2({
              instanceId,
              settings,
              enableTextTurns: true,
            });
            const opened = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-g3-restart"),
              modelSelection,
              runtimePolicy,
              resumeFromSession: previousSession,
              initialNativeThreadId: originalInput.providerThread.nativeThreadRef!.nativeId!,
              initialProviderItemIdentityVersion: 2,
            });
            yield* opened.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
            yield* Stream.runForEach(opened.events, (event) =>
              Effect.gen(function* () {
                observed.push(event);
                yield* Queue.offer(events, event);
              }),
            ).pipe(Effect.forkScoped);
            const { message, ...run } = originalInput;
            expect(opened.resumeTurn).toBeTypeOf("function");
            const callsBeforeResume = state.calls.length;
            state.omitResumeState = snapshot === "omitted";
            state.prompt = {
              kind: "approval",
              promptId: "restart-approval",
              duplicate: snapshot === "duplicate",
            };
            if (snapshot === "terminal" || snapshot === "unknown") {
              state.resumePending = [];
            }
            if (snapshot === "wrong-input" || snapshot === "missing-input") {
              state.resumePending = [
                {
                  admission_id: "admission-1",
                  ...(snapshot === "wrong-input" ? { input_id: "foreign-input" } : {}),
                },
              ];
            }
            if (
              snapshot === "unknown" ||
              snapshot === "wrong-input" ||
              snapshot === "missing-input"
            ) {
              if (snapshot === "unknown") state.receiptOverride = "unknown";
              const error = yield* Effect.flip(
                opened.resumeTurn!({ ...run, messageId: message.messageId }),
              );
              expect(error).toMatchObject(
                snapshot === "unknown"
                  ? {
                      detail: "Hermes recovery did not return a supported terminal receipt",
                    }
                  : {
                      detail: "Invalid Hermes pending prompt resume",
                      cause: {
                        message: "Hermes resume admission is foreign or ambiguous",
                      },
                    },
              );
              expect(
                state.calls
                  .slice(callsBeforeResume)
                  .filter(({ method }) => method === "prompt.receipt"),
              ).toHaveLength(snapshot === "unknown" ? 1 : 0);
              expect(observed).toEqual([]);
              expect(state.submissions).toHaveLength(1);
              const store = new HermesSessionStore(
                NodePath.join(directory, "state", "sessions.sqlite3"),
              );
              try {
                expect(store.getTextTurnReceipt(String(state.submissions[0]!.input_id))).toEqual(
                  receipt,
                );
              } finally {
                store.close();
              }
              return;
            }
            if (snapshot !== "complete" && snapshot !== "terminal") {
              const error = yield* Effect.flip(
                opened.resumeTurn!({ ...run, messageId: message.messageId }),
              );
              expect(error).toMatchObject(
                snapshot === "omitted"
                  ? {
                      detail: "Invalid Hermes pending prompt resume",
                      cause: {
                        message: "Hermes resume has no canonical pending prompt state",
                      },
                    }
                  : { detail: "Hermes resumed prompts are ambiguous" },
              );
              yield* Effect.yieldNow;
              expect(observed).toEqual([]);
              const methods = state.calls.slice(callsBeforeResume).map(({ method }) => method);
              expect(methods.filter((method) => method !== "runtime.describe")).toEqual([
                "session.resume",
              ]);
              return;
            }
            if (snapshot === "terminal") {
              yield* opened.resumeTurn!({
                ...run,
                messageId: message.messageId,
              });
              let terminal: ProviderAdapter.ProviderAdapterEvent | undefined;
              while (terminal === undefined) {
                const event = yield* Queue.take(events);
                if (event.type === "turn.terminal") terminal = event;
              }
              expect(terminal).toMatchObject({ status: "completed" });
              expect(
                state.calls
                  .slice(callsBeforeResume)
                  .filter((call) => call.method === "prompt.receipt"),
              ).toEqual([
                expect.objectContaining({
                  params: {
                    session_id: "session-a",
                    admission_id: "admission-1",
                    include_result: true,
                  },
                }),
              ]);
              expect(state.submissions).toHaveLength(1);
              expect(state.promptAnswers).toHaveLength(0);
              expect(
                state.calls
                  .slice(callsBeforeResume)
                  .some((call) => call.method === "prompt.interrupt"),
              ).toBe(false);
              return;
            }
            yield* opened.resumeTurn!({ ...run, messageId: message.messageId });
            while (true) {
              const event = yield* Queue.take(events);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending" &&
                event.runtimeRequest.nativeRequestRef?.nativeId === "restart-approval"
              ) {
                expect(event.runtimeRequest.id).toBe(originalRequestId);
                expect(observed.slice(0, observed.indexOf(event))).toContainEqual(
                  expect.objectContaining({
                    type: "provider_turn.updated",
                    providerTurn: expect.objectContaining({
                      id: event.runtimeRequest.providerTurnId,
                      status: "running",
                    }),
                  }),
                );
                break;
              }
            }
            expect(
              state.calls
                .slice(callsBeforeResume)
                .filter((call) =>
                  [
                    "prompt.submit",
                    "approval.respond",
                    "clarify.respond",
                    "session.interrupt",
                    "prompt.resolve_unknown",
                  ].includes(call.method),
                ),
            ).toHaveLength(0);
            yield* opened.respondToRuntimeRequest({
              requestId: originalRequestId!,
              decision: "accept",
            });
            while (true) {
              const event = yield* Queue.take(events);
              if (event.type === "turn.terminal") {
                expect(event.status).toBe("completed");
                break;
              }
            }
            expect(
              observed.filter(
                (event) =>
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status === "pending" &&
                  event.runtimeRequest.nativeRequestRef?.nativeId === "restart-approval",
              ),
            ).toHaveLength(1);
            expect(state.promptAnswers).toHaveLength(1);
            expect(state.submissions).toHaveLength(1);
          }),
        );
      }).pipe(Effect.timeout("10 seconds")),
  );

  it.live("recovers an answer-send failure without duplicating the answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hermes-g3-answer-fault-"),
        );
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-answer-fault"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
          Effect.forkScoped,
        );
        const nextRequest = (promptId: string, live = false) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(events);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.nativeRequestRef?.nativeId === promptId &&
                event.runtimeRequest.status === "pending" &&
                (!live || event.runtimeRequest.responseCapability.type === "live")
              ) {
                return event.runtimeRequest;
              }
            }
          });
        const nextTerminal = Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal") return event;
          }
        });

        state.prompt = {
          kind: "approval",
          promptId: "before-answer",
          choices: ["deny"],
        };
        yield* opened.startTurn(turnInput(providerThread, cwd, 1, "fail before answer"));
        const beforeAnswer = yield* nextRequest("before-answer");
        state.failNextResponseSend = true;
        const sendError = yield* Effect.flip(
          opened.respondToRuntimeRequest({
            requestId: beforeAnswer.id,
            decision: "decline",
          }),
        );
        expect(sendError.message).toContain("Hermes response outcome is uncertain");
        expect(
          state.calls.some(
            (call) =>
              call.method === "approval.respond" && call.params.prompt_id === "before-answer",
          ),
        ).toBe(false);
        expect(state.promptAnswers).toHaveLength(0);

        state.sockets.at(-1)!.close();
        const reoffered = yield* nextRequest("before-answer", true);
        yield* opened.respondToRuntimeRequest({
          requestId: reoffered.id,
          decision: "decline",
        });
        expect(yield* nextTerminal).toMatchObject({ status: "completed" });
        expect(state.promptAnswers).toHaveLength(1);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("recovers when journaling fails after the resolution commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hermes-g3-resolution-"),
        );
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-resolution"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
          Effect.forkScoped,
        );

        state.prompt = {
          kind: "approval",
          promptId: "approval-4",
          choices: ["deny"],
        };
        yield* opened.startTurn(turnInput(providerThread, cwd, 1, "fail after resolution commit"));
        let request: OrchestrationV2RuntimeRequest | undefined;
        while (!request) {
          const event = yield* Queue.take(events);
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.nativeRequestRef?.nativeId === "approval-4"
          ) {
            request = event.runtimeRequest;
          }
        }
        const settle = HermesSessionStore.prototype.settleTextTurnInteraction;
        vi.spyOn(HermesSessionStore.prototype, "settleTextTurnInteraction").mockImplementationOnce(
          function (this: HermesSessionStore, ...args) {
            Reflect.apply(settle, this, args);
            throw new Error("resolution journal failed after commit");
          },
        );
        const settlementError = yield* Effect.flip(
          opened.respondToRuntimeRequest({
            requestId: request.id,
            decision: "decline",
          }),
        );
        expect(settlementError.message).toContain("Hermes response outcome is uncertain");
        expect(state.promptAnswers).toHaveLength(1);

        state.sockets.at(-1)!.close();
        let recoveredRequest: OrchestrationV2RuntimeRequest | undefined;
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "runtime_request.updated" && event.runtimeRequest.id === request.id) {
            recoveredRequest = event.runtimeRequest;
          }
          if (event.type === "turn.terminal") {
            expect(event).toMatchObject({ status: "completed" });
            break;
          }
        }
        expect(recoveredRequest?.status).toBe("resolved");
        expect(recoveredRequest).not.toHaveProperty("decision");
        yield* opened.respondToRuntimeRequest({
          requestId: request.id,
          decision: "decline",
        });
        expect(state.calls.filter((call) => call.method === "approval.respond")).toHaveLength(1);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("does not submit when the pre-submit turn journal fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hermes-g3-turn-journal-"),
        );
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-turn-journal"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const reserveTextTurn = vi
          .spyOn(HermesSessionStore.prototype, "reserveTextTurn")
          .mockImplementationOnce(() => {
            throw new Error("journal unavailable");
          });

        const callCount = state.calls.length;
        const failure = yield* Effect.flip(
          opened.startTurn(turnInput(providerThread, cwd, 1, "journal failure")),
        );

        expect(reserveTextTurn).toHaveBeenCalledTimes(1);
        expect(failure._tag).toBe("ProviderAdapterProtocolError");
        expect(state.submissions).toHaveLength(0);
        expect(state.calls).toHaveLength(callCount);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("fails before prompt projection when interaction journaling fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-journal-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-journal"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) =>
          Effect.gen(function* () {
            observed.push(event);
            yield* Queue.offer(events, event);
          }),
        ).pipe(Effect.forkScoped);
        vi.spyOn(HermesSessionStore.prototype, "recordTextTurnInteraction").mockImplementationOnce(
          () => {
            throw new Error("journal unavailable");
          },
        );
        state.prompt = { kind: "approval", promptId: "approval-journal" };
        yield* opened.startTurn(turnInput(providerThread, cwd, 1, "journal failure"));
        let terminal:
          | Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
          | undefined;
        while (!terminal) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") terminal = event;
        }
        expect(terminal.status).toBe("failed");
        expect(
          observed.some(
            (event) =>
              event.type === "runtime_request.updated" ||
              (event.type === "turn_item.updated" &&
                (event.turnItem.type === "approval_request" ||
                  event.turnItem.type === "user_input_request")),
          ),
        ).toBe(false);
        expect(state.promptAnswers).toHaveLength(0);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live.each([{ mode: "mismatched" }, { mode: "ambiguous" }] as const)(
    "fails closed on a $mode prompt without answering",
    ({ mode }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), `hermes-g3-${mode}-`),
          );
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`provider-session-g3-${mode}`),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(opened.events, (event) =>
            Effect.gen(function* () {
              observed.push(event);
              yield* Queue.offer(events, event);
            }),
          ).pipe(Effect.forkScoped);
          state.prompt = {
            kind: "approval",
            promptId: `prompt-${mode}`,
            ...(mode === "mismatched" ? { generation: 2 } : { duplicate: true }),
          };
          yield* opened.startTurn(turnInput(providerThread, cwd, 1, "reject bad prompt"));
          if (mode === "ambiguous") state.sockets.at(-1)!.close();
          let terminal:
            | Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
            | undefined;
          while (!terminal) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal") terminal = event;
          }
          expect(terminal.status).toBe("failed");
          expect(state.promptAnswers).toHaveLength(0);
          const requests = observed.filter((event) => event.type === "runtime_request.updated");
          expect(requests).toHaveLength(mode === "ambiguous" ? 2 : 0);
          if (mode === "ambiguous" && requests.at(-1)?.type === "runtime_request.updated") {
            expect(requests.at(-1)?.runtimeRequest.status).toBe("expired");
          }
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );
  it.live.each(["automatic", "operator"] as const)(
    "settles an exact unknown ordinary admission before new work (%s)",
    (mode) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "hermes-g4-ordinary-recovery-"),
          );
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-g4-ordinary-recovery"),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const observed: Array<ProviderAdapter.ProviderAdapterEvent> = [];
          yield* Stream.runForEach(opened.events, (event) =>
            Effect.gen(function* () {
              observed.push(event);
              yield* Queue.offer(events, event);
            }),
          ).pipe(Effect.forkScoped);

          state.nextOutcome = "interrupted";
          yield* opened.startTurn(turnInput(providerThread, cwd, 1, "held ordinary work"));
          const oldInputId = String(state.submissions[0]!.input_id);
          let oldReceipt: ReturnType<HermesSessionStore["getTextTurnReceipt"]> = null;
          yield* Effect.promise(() =>
            expect
              .poll(() => {
                const store = new HermesSessionStore(
                  NodePath.join(directory, "state", "sessions.sqlite3"),
                );
                oldReceipt = store.getTextTurnReceipt(oldInputId);
                store.close();
                return oldReceipt?.status;
              })
              .toBe("started"),
          );
          state.resumePending = [{ ...oldReceipt!, input_id: oldInputId, status: "unknown" }];
          state.restartStatus = "unknown";
          if (mode === "operator") state.receiptOverride = "unknown";
          state.sockets.at(-1)!.close();
          while (!observed.some((event) => event.type === "turn.terminal")) {
            yield* Queue.take(events);
          }
          expect(observed.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
          expect(
            state.calls
              .filter(
                (call) =>
                  call.method === "session.interrupt" || call.method === "prompt.resolve_unknown",
              )
              .map((call) => call.method),
          ).toEqual(Array(mode === "automatic" ? 1 : 2).fill("prompt.resolve_unknown"));
          if (mode === "operator") {
            const error = yield* Effect.flip(
              opened.startTurn(
                turnInput(providerThread, cwd, 2, "new work after ordinary recovery"),
              ),
            );
            expect(error).toMatchObject({
              _tag: "ProviderAdapterProtocolError",
            });
            expect(state.submissions).toHaveLength(1);
            state.receiptOverride = null;
          }
          state.resumePending = [];
          state.prompt = {
            kind: "clarify",
            promptId: "after-ordinary-recovery",
          };
          yield* opened.startTurn(
            turnInput(providerThread, cwd, 2, "new work after ordinary recovery"),
          );
          state.setCurrentAuthority();
          state.restartStatus = null;
          while (
            !observed.some(
              (event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.nativeRequestRef?.nativeId === "after-ordinary-recovery",
            )
          ) {
            yield* Queue.take(events);
          }

          expect(state.submissions.map((submission) => submission.text)).toEqual([
            "held ordinary work",
            "new work after ordinary recovery",
          ]);
          expect(observed.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
          expect(
            state.calls
              .filter(
                (call) =>
                  call.method === "session.interrupt" || call.method === "prompt.resolve_unknown",
              )
              .map((call) => call.method),
          ).toEqual(Array(mode === "automatic" ? 1 : 2).fill("prompt.resolve_unknown"));
          const store = new HermesSessionStore(
            NodePath.join(directory, "state", "sessions.sqlite3"),
          );
          const original = store.getTextTurnReceipt(String(state.submissions[0]!.input_id));
          expect(original).toMatchObject({
            status: "terminal",
            outcome: "interrupted",
          });
          expect(store.get(threadId)).toMatchObject({
            instanceId: "instance-b",
            authorityEpoch: 5,
          });
          store.close();
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live.each([
    {
      status: "unknown",
      cleanup: "prompt.resolve_unknown",
      unlock: true,
      dropResponse: true,
    },
    {
      status: "unknown",
      cleanup: "prompt.resolve_unknown",
      unlock: true,
      restartingSocket: "refused",
    },
    {
      status: "unknown",
      cleanup: "prompt.resolve_unknown",
      unlock: true,
      restartingSocket: 503,
    },
    { status: "unknown", cleanup: null, unlock: false, restartingSocket: 401 },
    {
      status: "unknown",
      cleanup: "prompt.resolve_unknown",
      unlock: true,
      queueBeforeStart: true,
    },
    {
      status: "started",
      cleanup: "session.interrupt",
      unlock: true,
      dropResponse: true,
    },
    { status: "started", cleanup: "session.interrupt", unlock: true },
    {
      status: "started",
      cleanup: "session.interrupt",
      unlock: false,
      wrongAck: true,
    },
    {
      status: "started",
      cleanup: "session.interrupt",
      unlock: true,
      delaySettlement: 1,
    },
    {
      status: "started",
      cleanup: "session.interrupt",
      unlock: false,
      delaySettlement: 2,
    },
    { status: "terminal", cleanup: null, unlock: true },
    { status: "queued", cleanup: null, unlock: false },
    { status: "unknown", cleanup: null, unlock: false, wrongIdentity: true },
    { status: "unknown", cleanup: null, unlock: false, missingPending: true },
    { status: "unknown", cleanup: null, unlock: false, duplicatePending: true },
  ] as const)(
    "cleans a later-epoch $status admission fail-closed (unlock=$unlock, initially queued=$queueBeforeStart, socket restarting=$restartingSocket)",
    ({ status, cleanup, unlock, ...fault }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "hermes-g3-restart-"),
          );
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              `provider-session-restart-${status}-${unlock}`,
            ),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
            Effect.forkScoped,
          );
          state.queueBeforeStart = fault.queueBeforeStart ?? false;
          state.prompt = { kind: "approval", promptId: "before-restart" };
          yield* opened.startTurn(turnInput(providerThread, cwd, 1, "wait for approval"));
          let pendingRequest: OrchestrationV2RuntimeRequest | undefined;
          while (!pendingRequest) {
            const event = yield* Queue.take(events);
            expect(event.type, JSON.stringify(event)).not.toBe("turn.terminal");
            if (event.type === "runtime_request.updated") pendingRequest = event.runtimeRequest;
          }

          state.restartStatus = status;
          if (status === "terminal") state.restartOutcome = "completed";
          state.dropNextCleanup = fault.dropResponse ?? false;
          state.interruptsBeforeSettlement = fault.delaySettlement ?? 0;
          if (fault.wrongAck) state.interruptAck.instanceId = "foreign-instance";
          state.wrongRecoveryIdentity = fault.wrongIdentity ?? false;
          state.missingRecoveryPending = fault.missingPending ?? false;
          state.duplicateRecoveryPending = fault.duplicatePending ?? false;
          if (fault.restartingSocket === "refused") {
            vi.mocked(fetch).mockRejectedValueOnce(
              new TypeError("fetch failed", {
                cause: Object.assign(new Error(), { code: "ECONNREFUSED" }),
              }),
            );
          } else if (fault.restartingSocket !== undefined) {
            vi.mocked(fetch).mockResolvedValueOnce(
              new Response(null, { status: fault.restartingSocket }),
            );
          }
          state.sockets.at(-1)!.close();
          let terminal:
            | Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
            | undefined;
          while (!terminal) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal") terminal = event;
          }
          expect(terminal.status).toBe(status === "terminal" ? "completed" : "failed");
          if (fault.delaySettlement && !unlock) {
            expect(JSON.stringify(terminal.failure)).toContain(
              "gateway_restart_recovery_pending: cleanup did not reach a terminal receipt",
            );
          }
          expect(state.calls.filter((call) => call.method === "session.events.since")).toHaveLength(
            0,
          );
          expect(state.submissions).toHaveLength(1);
          expect(state.promptAnswers).toHaveLength(0);
          const cleanupCalls = state.calls.filter(
            (call) =>
              call.method === "session.interrupt" || call.method === "prompt.resolve_unknown",
          );
          const attempts = fault.delaySettlement ? 2 : cleanup ? 1 : 0;
          expect(cleanupCalls.map((call) => call.method)).toEqual(Array(attempts).fill(cleanup));
          if (attempts === 2) {
            expect(cleanupCalls[1]?.params).toEqual(cleanupCalls[0]?.params);
            const first = state.calls.indexOf(cleanupCalls[0]!);
            expect(state.calls[first + 1]?.method).toBe("prompt.receipt");
          }
          if (fault.wrongAck) {
            const afterAck = state.calls.slice(state.calls.indexOf(cleanupCalls[0]!) + 1);
            expect(afterAck.some((call) => call.method === "prompt.receipt")).toBe(false);
          }

          const stale = yield* Effect.flip(
            opened.respondToRuntimeRequest({
              requestId: pendingRequest.id,
              decision: "accept",
            }),
          );
          expect(stale._tag).toBe("ProviderAdapterProtocolError");
          expect(state.calls.filter((call) => call.method === "approval.respond")).toHaveLength(0);

          if (unlock) {
            if (status !== "terminal") {
              expect(JSON.stringify(terminal.failure)).toContain(
                "original prompt was not re-executed",
              );
            }
            state.setCurrentAuthority();
            state.restartStatus = null;
            state.queueBeforeStart = false;
            state.prompt = {
              kind: "clarify",
              promptId: `after-restart-${status}`,
            };
            yield* opened.startTurn(turnInput(providerThread, cwd, 2, "later work"));
            let laterRequest: OrchestrationV2RuntimeRequest | undefined;
            while (!laterRequest) {
              const event = yield* Queue.take(events);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.nativeRequestRef?.nativeId === `after-restart-${status}`
              ) {
                laterRequest = event.runtimeRequest;
              }
            }
            expect(state.submissions).toHaveLength(2);
          } else {
            const blocked = yield* Effect.flip(
              opened.startTurn(turnInput(providerThread, cwd, 2, "must stay fenced")),
            );
            expect(blocked._tag).toBe("ProviderAdapterProtocolError");
            expect(state.submissions).toHaveLength(1);
          }
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );
  it.live("G3 recovers an image reservation that crashed before its first upload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        let staged: unknown;
        const { directory, original, terminal } = yield* runD6Turn(
          state,
          (reserved) => {
            state.resumePending = [];
            const store = new HermesSessionStore(
              NodePath.join(process.env.HERMES_STATE_DIR!, "sessions.sqlite3"),
            );
            staged = store.getPendingImage(reserved!.input_id);
            store.close();
          },
          true,
          {
            attachmentId: "image-1",
            filename: "image.png",
            mime: "image/png",
            contentBase64: "AAECAw==",
          },
        );
        expect(staged).toMatchObject({
          uploadClaimed: false,
          contentBase64: "AAECAw==",
        });
        expect(terminal.status).toBe("completed");
        expect(state.calls.filter((call) => call.method === "image.attach_bytes")).toHaveLength(1);
        expect(state.calls.find((call) => call.method === "image.attach_bytes")).toMatchObject({
          params: {
            session_id: "session-a",
            filename: "image.png",
            content_base64: "AAECAw==",
          },
        });
        expect(state.submissions).toEqual([
          {
            session_id: "session-a",
            input_id: original!.input_id,
            text: "exact journal-only input",
            attachments: [
              {
                path: "/profile/cache/images/upload-1.png",
                mime: "image/png",
              },
            ],
          },
        ]);
        const store = new HermesSessionStore(NodePath.join(directory, "state", "sessions.sqlite3"));
        expect(store.getPendingImage(original!.input_id)).toBeNull();
        store.close();
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 reuses the durable attached identity without uploading again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        const { original, receipt, terminal } = yield* runD6Turn(state, (reserved) => {
          state.resumePending = [];
          const store = new HermesSessionStore(
            NodePath.join(process.env.HERMES_STATE_DIR!, "sessions.sqlite3"),
          );
          store.reservePendingImage({
            inputId: reserved!.input_id,
            sessionId: "session-a",
            attachmentId: "image-1",
            filename: "image.png",
            contentBase64: "AAECAw==",
            mime: "image/png",
          });
          store.recordAttachedImage({
            inputId: reserved!.input_id,
            attachmentId: "image-1",
            path: "/profile/cache/images/upload-1.png",
            mime: "image/png",
            bytes: 4,
          });
          store.close();
        });
        expect(terminal.status).toBe("completed");
        expect(receipt).toMatchObject({ status: "terminal" });
        expect(state.calls.filter((call) => call.method === "image.attach_bytes")).toHaveLength(0);
        expect(state.submissions).toEqual([
          {
            session_id: "session-a",
            input_id: original!.input_id,
            text: "exact journal-only input",
            attachments: [
              {
                path: "/profile/cache/images/upload-1.png",
                mime: "image/png",
              },
            ],
          },
        ]);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 fences an ambiguous attach instead of duplicating the image", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        let inputId = "";
        const error = yield* Effect.flip(
          runD6Turn(state, (reserved) => {
            state.resumePending = [];
            inputId = reserved!.input_id;
            const store = new HermesSessionStore(
              NodePath.join(process.env.HERMES_STATE_DIR!, "sessions.sqlite3"),
            );
            store.reservePendingImage({
              inputId: reserved!.input_id,
              sessionId: "session-a",
              attachmentId: "image-1",
              filename: "image.png",
              contentBase64: "AAECAw==",
              mime: "image/png",
            });
            store.claimPendingImage(reserved!.input_id);
            store.close();
          }),
        );
        expect(error).toMatchObject({
          detail: "Hermes image attach has an ambiguous prior result; refusing a duplicate upload",
        });
        expect(state.calls.filter((call) => call.method === "image.attach_bytes")).toHaveLength(0);
        expect(state.submissions).toEqual([]);
        const store = new HermesSessionStore(
          NodePath.join(process.env.HERMES_STATE_DIR!, "sessions.sqlite3"),
        );
        expect(store.getPendingImage(inputId)).toMatchObject({
          uploadClaimed: true,
          contentBase64: "",
        });
        store.close();
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live.each([
    {
      mode: "declared oversize",
      sizeBytes: 10 * 1024 * 1024 + 1,
      imageBytes: 4,
      imageMime: "image/png",
    },
    {
      mode: "declared size mismatch",
      sizeBytes: 5,
      imageBytes: 4,
      imageMime: "image/png",
    },
    {
      mode: "missing returned bytes",
      sizeBytes: 4,
      imageBytes: null,
      imageMime: "image/png",
    },
    {
      mode: "returned size mismatch",
      sizeBytes: 4,
      imageBytes: 5,
      imageMime: "image/png",
    },
    {
      mode: "returned MIME mismatch",
      sizeBytes: 4,
      imageBytes: 4,
      imageMime: "image/jpeg",
    },
  ])(
    "G3 rejects $mode without submitting the prompt",
    ({ mode, sizeBytes, imageBytes, imageMime }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "hermes-g3-invalid-"),
          );
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          state.imageBytes = imageBytes;
          state.imageMime = imageMime;
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const imagePath = NodePath.join(directory, "image.png");
          NodeFS.writeFileSync(imagePath, Buffer.from([0, 1, 2, 3]));
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
            resolveAttachmentPath: () => imagePath,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`provider-session-g3-${mode}`),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const input = turnInput(providerThread, cwd, 1, "inspect this image");
          const error = yield* Effect.flip(
            opened.startTurn({
              ...input,
              message: {
                ...input.message,
                attachments: [
                  {
                    type: "image",
                    id: "image-1",
                    name: "image.png",
                    mimeType: "image/png",
                    sizeBytes,
                  },
                ],
              },
            }),
          );
          expect(error._tag).toBe("ProviderAdapterProtocolError");
          expect(state.submissions).toEqual([]);
          expect(state.calls.filter((call) => call.method === "image.attach_bytes")).toHaveLength(
            mode === "declared oversize" || mode === "declared size mismatch" ? 0 : 1,
          );
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 stages one image before the exact prompt submission", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-image-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const imagePath = NodePath.join(directory, "image.png");
        NodeFS.writeFileSync(imagePath, Buffer.from([0, 1, 2, 3]));
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
          resolveAttachmentPath: () => imagePath,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-image"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
          Effect.forkScoped,
        );
        const input = turnInput(providerThread, cwd, 1, "inspect this image");
        yield* opened.startTurn({
          ...input,
          message: {
            ...input.message,
            attachments: [
              {
                type: "image",
                id: "image-1",
                name: "image.png",
                mimeType: "image/png",
                sizeBytes: 4,
              },
            ],
          },
        });
        let terminal: ProviderAdapter.ProviderAdapterEvent | undefined;
        while (terminal?.type !== "turn.terminal") terminal = yield* Queue.take(events);
        expect(terminal.status).toBe("completed");
        expect(
          state.calls
            .filter((call) => ["image.attach_bytes", "prompt.submit"].includes(call.method))
            .map((call) => call.method),
        ).toEqual(["image.attach_bytes", "prompt.submit"]);
        expect(state.calls.find((call) => call.method === "image.attach_bytes")?.params).toEqual({
          session_id: "session-a",
          content_base64: "AAECAw==",
          filename: "image.png",
        });
        expect(state.submissions).toEqual([
          {
            session_id: "session-a",
            input_id: expect.any(String),
            text: "inspect this image",
            attachments: [{ path: "/profile/cache/images/upload-1.png", mime: "image/png" }],
          },
        ]);
        const store = new HermesSessionStore(
          NodePath.join(directory, "state", "sessions.sqlite3"),
          true,
        );
        const inputId = state.submissions[0]!.input_id as string;
        expect(store.getPendingImage(inputId)).toBeNull();
        expect(store.getAttachedImage(inputId)).toMatchObject({
          path: "/profile/cache/images/upload-1.png",
          mime: "image/png",
        });
        store.close();
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 stages multiple images in order before the exact prompt submission", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hermes-g3-multi-image-"),
        );
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const state = installSocket();
        state.imageResponder = (params, index) => {
          const filename = String(params.filename ?? `upload-${index}.jpg`);
          const mime = filename.endsWith(".png") ? "image/png" : "image/jpeg";
          const bytes = Buffer.from(String(params.content_base64 ?? ""), "base64").byteLength;
          return {
            path: `/profile/cache/images/${index}-${filename}`,
            mime,
            bytes,
          };
        };
        const settings = configure(directory);
        const cwd = NodePath.join(directory, "work");
        const firstPath = NodePath.join(directory, "ribeye.jpg");
        const secondPath = NodePath.join(directory, "tenderloin.jpg");
        const thirdPath = NodePath.join(directory, "seasoning.png");
        NodeFS.writeFileSync(firstPath, Buffer.from([1, 2, 3, 4]));
        NodeFS.writeFileSync(secondPath, Buffer.from([5, 6, 7, 8, 9]));
        NodeFS.writeFileSync(thirdPath, Buffer.from([10, 11, 12]));
        const paths = new Map([
          ["image-1", firstPath],
          ["image-2", secondPath],
          ["image-3", thirdPath],
        ]);
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
          resolveAttachmentPath: (attachment) => paths.get(attachment.id) ?? null,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-g3-multi-image"),
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const providerThread = yield* opened.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: {
            cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
          Effect.forkScoped,
        );
        const input = turnInput(providerThread, cwd, 1, "Season these cuts");
        yield* opened.startTurn({
          ...input,
          message: {
            ...input.message,
            attachments: [
              {
                type: "image",
                id: "image-1",
                name: "ribeye.jpg",
                mimeType: "image/jpeg",
                sizeBytes: 4,
              },
              {
                type: "image",
                id: "image-2",
                name: "tenderloin.jpg",
                mimeType: "image/jpeg",
                sizeBytes: 5,
              },
              {
                type: "image",
                id: "image-3",
                name: "seasoning.png",
                mimeType: "image/png",
                sizeBytes: 3,
              },
            ],
          },
        });
        let terminal: ProviderAdapter.ProviderAdapterEvent | undefined;
        while (terminal?.type !== "turn.terminal") terminal = yield* Queue.take(events);
        expect(terminal.status).toBe("completed");
        expect(
          state.calls
            .filter((call) => ["image.attach_bytes", "prompt.submit"].includes(call.method))
            .map((call) => call.method),
        ).toEqual([
          "image.attach_bytes",
          "image.attach_bytes",
          "image.attach_bytes",
          "prompt.submit",
        ]);
        expect(state.submissions).toEqual([
          {
            session_id: "session-a",
            input_id: expect.any(String),
            text: "Season these cuts",
            attachments: [
              { path: "/profile/cache/images/1-ribeye.jpg", mime: "image/jpeg" },
              { path: "/profile/cache/images/2-tenderloin.jpg", mime: "image/jpeg" },
              { path: "/profile/cache/images/3-seasoning.png", mime: "image/png" },
            ],
          },
        ]);
        const store = new HermesSessionStore(
          NodePath.join(directory, "state", "sessions.sqlite3"),
          true,
        );
        const inputId = state.submissions[0]!.input_id as string;
        expect(store.getPendingImages(inputId)).toEqual([]);
        expect(store.getAttachedImages(inputId).map((image) => image.path)).toEqual([
          "/profile/cache/images/1-ribeye.jpg",
          "/profile/cache/images/2-tenderloin.jpg",
          "/profile/cache/images/3-seasoning.png",
        ]);
        store.close();
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 recovers a multi-image turn without re-uploading an already attached image", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const state = installSocket();
        state.imageResponder = () => ({
          path: "/profile/cache/images/upload-2.jpg",
          mime: "image/jpeg",
          bytes: 5,
        });
        const { original, terminal } = yield* runD6Turn(state, (reserved) => {
          state.resumePending = [];
          const store = new HermesSessionStore(
            NodePath.join(process.env.HERMES_STATE_DIR!, "sessions.sqlite3"),
          );
          store.reservePendingImage(
            {
              inputId: reserved!.input_id,
              sessionId: "session-a",
              attachmentId: "image-1",
              filename: "first.png",
              contentBase64: "AAECAw==",
              mime: "image/png",
            },
            0,
          );
          store.recordAttachedImage({
            inputId: reserved!.input_id,
            attachmentId: "image-1",
            path: "/profile/cache/images/upload-1.png",
            mime: "image/png",
            bytes: 4,
          });
          store.reservePendingImage(
            {
              inputId: reserved!.input_id,
              sessionId: "session-a",
              attachmentId: "image-2",
              filename: "second.jpg",
              contentBase64: "BQYHCAk=",
              mime: "image/jpeg",
            },
            1,
          );
          store.close();
        });
        expect(terminal.status).toBe("completed");
        expect(state.calls.filter((call) => call.method === "image.attach_bytes")).toHaveLength(1);
        expect(state.calls.find((call) => call.method === "image.attach_bytes")?.params).toEqual({
          session_id: "session-a",
          filename: "second.jpg",
          content_base64: "BQYHCAk=",
        });
        expect(state.submissions).toEqual([
          {
            session_id: "session-a",
            input_id: original!.input_id,
            text: "exact journal-only input",
            attachments: [
              { path: "/profile/cache/images/upload-1.png", mime: "image/png" },
              { path: "/profile/cache/images/upload-2.jpg", mime: "image/jpeg" },
            ],
          },
        ]);
      }),
    ).pipe(Effect.timeout("10 seconds")),
  );

  it.live(
    "G3 rejects unsupported files and over-limit media batches with typed attachment reasons",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-reject-"));
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const imagePath = NodePath.join(directory, "image.png");
          NodeFS.writeFileSync(imagePath, Buffer.from([0, 1, 2, 3]));
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
            resolveAttachmentPath: () => imagePath,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-g3-reject"),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const input = turnInput(providerThread, cwd, 1, "check attachment");

          const unsupportedError = yield* Effect.flip(
            opened.startTurn({
              ...input,
              message: {
                ...input.message,
                attachments: [
                  {
                    type: "file",
                    id: "pdf-1",
                    name: "layout.pdf",
                    mimeType: "application/pdf",
                    sizeBytes: 1024,
                  },
                ],
              },
            }),
          );
          expect(unsupportedError).toMatchObject({
            _tag: "ProviderAdapterProtocolError",
            reason: "unsupported_attachment",
            detail: expect.stringContaining("PNG, JPEG, GIF, and WebP"),
          });
          if (unsupportedError._tag === "ProviderAdapterProtocolError") {
            expect(unsupportedError.detail).not.toContain("one image");
          }

          const tooManyError = yield* Effect.flip(
            opened.startTurn({
              ...input,
              message: {
                ...input.message,
                attachments: Array.from({ length: 11 }, (_, idx) => ({
                  type: "image" as const,
                  id: `image-${idx + 1}`,
                  name: `image-${idx + 1}.png`,
                  mimeType: "image/png",
                  sizeBytes: 4,
                })),
              },
            }),
          );
          expect(tooManyError).toMatchObject({
            _tag: "ProviderAdapterProtocolError",
            reason: "too_many_attachments",
          });

          const tooLargeImageBatchError = yield* Effect.flip(
            opened.startTurn({
              ...input,
              message: {
                ...input.message,
                attachments: Array.from({ length: 9 }, (_, idx) => ({
                  type: "image" as const,
                  id: `big-${idx + 1}`,
                  name: `big-${idx + 1}.jpg`,
                  mimeType: "image/jpeg",
                  sizeBytes: 10 * 1024 * 1024,
                })),
              },
            }),
          );
          expect(tooLargeImageBatchError).toMatchObject({
            _tag: "ProviderAdapterProtocolError",
            reason: "attachment_too_large",
          });

          const tooLargeMediaBatchError = yield* Effect.flip(
            opened.startTurn({
              ...input,
              message: {
                ...input.message,
                attachments: Array.from({ length: 3 }, (_, idx) => ({
                  type: "file" as const,
                  id: `video-${idx + 1}`,
                  name: `clip-${idx + 1}.mp4`,
                  mimeType: "video/mp4",
                  sizeBytes: 45 * 1024 * 1024,
                })),
              },
            }),
          );
          expect(tooLargeMediaBatchError).toMatchObject({
            _tag: "ProviderAdapterProtocolError",
            reason: "attachment_too_large",
          });

          expect(
            state.calls.filter((call) =>
              ["image.attach_bytes", "media.attach_bytes"].includes(call.method),
            ),
          ).toHaveLength(0);
          expect(state.submissions).toEqual([]);

          const filtered = opened.filterCarriedAttachments?.([
            {
              type: "file",
              id: "pdf-1",
              name: "layout.pdf",
              mimeType: "application/pdf",
              sizeBytes: 1024,
            },
            {
              type: "file",
              id: "video-1",
              name: "spice-rack.mp4",
              mimeType: "video/mp4",
              sizeBytes: 1024,
            },
            {
              type: "image",
              id: "oversize-1",
              name: "huge.png",
              mimeType: "image/png",
              sizeBytes: 11 * 1024 * 1024,
            },
            {
              type: "image",
              id: "ok-1",
              name: "ok-1.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 4,
            },
            {
              type: "image",
              id: "ok-2",
              name: "ok-2.png",
              mimeType: "image/png",
              sizeBytes: 4,
            },
          ]);
          expect(filtered?.map((attachment) => attachment.id)).toEqual([
            "video-1",
            "oversize-1",
            "ok-1",
            "ok-2",
          ]);
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live(
    "G3 attaches a video alongside multiple images via media.attach_bytes and image.attach_bytes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-g3-mixed-"));
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          state.imageResponder = (params, index) => ({
            path: `/profile/cache/images/${index}-${String(params.filename)}`,
            mime: String(params.filename).endsWith(".jpg") ? "image/jpeg" : "image/png",
            bytes: Buffer.from(String(params.content_base64), "base64").length,
          });
          state.mediaResponder = (params, index) => ({
            path: `/profile/cache/media/${index}-${String(params.filename)}`,
            mime: "video/mp4",
            kind: "video",
            bytes: Buffer.from(String(params.content_base64), "base64").length,
          });
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const videoDiskPath = NodePath.join(directory, "video-1.bin");
          const imagePath1 = NodePath.join(directory, "corner.jpg");
          const imagePath2 = NodePath.join(directory, "wall.png");
          NodeFS.writeFileSync(videoDiskPath, Buffer.from([10, 11, 12, 13, 14, 15]));
          NodeFS.writeFileSync(imagePath1, Buffer.from([1, 2, 3, 4]));
          NodeFS.writeFileSync(imagePath2, Buffer.from([5, 6, 7]));
          const pathsById: Record<string, string> = {
            "video-1": videoDiskPath,
            "image-1": imagePath1,
            "image-2": imagePath2,
          };
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
            resolveAttachmentPath: (attachment) => pathsById[attachment.id] ?? null,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-g3-mixed"),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
            Effect.forkScoped,
          );
          const input = turnInput(providerThread, cwd, 1, "How should I arrange this play area?");
          yield* opened.startTurn({
            ...input,
            message: {
              ...input.message,
              attachments: [
                {
                  type: "file",
                  id: "video-1",
                  name: "PXL_20261225_154138205.mp4",
                  mimeType: "video/mp4",
                  sizeBytes: 6,
                },
                {
                  type: "image",
                  id: "image-1",
                  name: "corner.jpg",
                  mimeType: "image/jpeg",
                  sizeBytes: 4,
                },
                {
                  type: "image",
                  id: "image-2",
                  name: "wall.png",
                  mimeType: "image/png",
                  sizeBytes: 3,
                },
              ],
            },
          });
          let terminal: ProviderAdapter.ProviderAdapterEvent | undefined;
          while (terminal?.type !== "turn.terminal") terminal = yield* Queue.take(events);
          expect(terminal.status).toBe("completed");
          expect(
            state.calls
              .filter((call) =>
                ["media.attach_bytes", "image.attach_bytes", "prompt.submit"].includes(call.method),
              )
              .map((call) => call.method),
          ).toEqual([
            "media.attach_bytes",
            "image.attach_bytes",
            "image.attach_bytes",
            "prompt.submit",
          ]);
          expect(state.calls.find((call) => call.method === "media.attach_bytes")?.params).toEqual({
            session_id: "session-a",
            filename: "video-1.mp4",
            content_base64: Buffer.from([10, 11, 12, 13, 14, 15]).toString("base64"),
          });
          expect(state.submissions).toEqual([
            {
              session_id: "session-a",
              input_id: expect.any(String),
              text: "How should I arrange this play area?",
              attachments: [
                { path: "/profile/cache/media/1-video-1.mp4", mime: "video/mp4" },
                { path: "/profile/cache/images/1-corner.jpg", mime: "image/jpeg" },
                { path: "/profile/cache/images/2-wall.png", mime: "image/png" },
              ],
            },
          ]);
          const store = new HermesSessionStore(
            NodePath.join(directory, "state", "sessions.sqlite3"),
            true,
          );
          const inputId = state.submissions[0]!.input_id as string;
          expect(store.getPendingImages(inputId)).toEqual([]);
          expect(store.getAttachedImages(inputId).map((item) => item.path)).toEqual([
            "/profile/cache/media/1-video-1.mp4",
            "/profile/cache/images/1-corner.jpg",
            "/profile/cache/images/2-wall.png",
          ]);
          store.close();
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live(
    "G3 accepts audio-only mp4 container responses and maps -32601 to unsupported_attachment",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "hermes-g3-video-edge-"),
          );
          cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
          const state = installSocket();
          state.mediaResponder = () => ({
            path: "/profile/cache/media/audio-only.mp4",
            mime: "audio/mp4",
            kind: "audio",
            bytes: 4,
          });
          const settings = configure(directory);
          const cwd = NodePath.join(directory, "work");
          const videoPath = NodePath.join(directory, "clip.mp4");
          NodeFS.writeFileSync(videoPath, Buffer.from([1, 2, 3, 4]));
          const adapter = makeHermesAdapterV2({
            instanceId,
            settings,
            enableTextTurns: true,
            resolveAttachmentPath: () => videoPath,
          });
          const opened = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-g3-video-edge"),
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const providerThread = yield* opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: {
              cwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Stream.runForEach(opened.events, (event) => Queue.offer(events, event)).pipe(
            Effect.forkScoped,
          );
          const firstInput = turnInput(providerThread, cwd, 1, "audio-only mp4");
          yield* opened.startTurn({
            ...firstInput,
            message: {
              ...firstInput.message,
              attachments: [
                {
                  type: "file",
                  id: "video-audio",
                  name: "voice-note.mp4",
                  mimeType: "video/mp4",
                  sizeBytes: 4,
                },
              ],
            },
          });
          let terminal: ProviderAdapter.ProviderAdapterEvent | undefined;
          while (terminal?.type !== "turn.terminal") terminal = yield* Queue.take(events);
          expect(terminal.status).toBe("completed");
          expect(state.submissions[0]?.attachments).toEqual([
            { path: "/profile/cache/media/audio-only.mp4", mime: "audio/mp4" },
          ]);

          state.rejectMediaMethodNotFound = true;
          const secondInput = turnInput(providerThread, cwd, 2, "unsupported on older server");
          const error = yield* Effect.flip(
            opened.startTurn({
              ...secondInput,
              message: {
                ...secondInput.message,
                attachments: [
                  {
                    type: "file",
                    id: "video-old-server",
                    name: "clip.mp4",
                    mimeType: "video/mp4",
                    sizeBytes: 4,
                  },
                ],
              },
            }),
          );
          expect(error).toMatchObject({
            _tag: "ProviderAdapterProtocolError",
            reason: "unsupported_attachment",
            detail: expect.stringContaining("media.attach_bytes"),
          });
          expect(state.submissions).toHaveLength(1);
          const thirdInput = turnInput(providerThread, cwd, 3, "follow-up text works after -32601");
          yield* opened.startTurn(thirdInput);
          terminal = undefined;
          while (terminal?.type !== "turn.terminal") terminal = yield* Queue.take(events);
          expect(terminal.status).toBe("completed");
          expect(state.submissions).toHaveLength(2);
          expect(state.submissions[1]?.attachments).toBeUndefined();
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live(
    "G3 recovers a mixed video and image turn without re-uploading an already attached video",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const state = installSocket();
          state.imageResponder = () => ({
            path: "/profile/cache/images/upload-2.jpg",
            mime: "image/jpeg",
            bytes: 5,
          });
          const { original, terminal } = yield* runD6Turn(state, (reserved) => {
            state.resumePending = [];
            const store = new HermesSessionStore(
              NodePath.join(process.env.HERMES_STATE_DIR!, "sessions.sqlite3"),
            );
            store.reservePendingImage(
              {
                inputId: reserved!.input_id,
                sessionId: "session-a",
                attachmentId: "video-1",
                filename: "room.mp4",
                contentBase64: "AAECAw==",
                mime: "video/mp4",
              },
              0,
            );
            store.recordAttachedImage({
              inputId: reserved!.input_id,
              attachmentId: "video-1",
              path: "/profile/cache/media/upload-1.mp4",
              mime: "video/mp4",
              bytes: 4,
            });
            store.reservePendingImage(
              {
                inputId: reserved!.input_id,
                sessionId: "session-a",
                attachmentId: "image-2",
                filename: "second.jpg",
                contentBase64: "BQYHCAk=",
                mime: "image/jpeg",
              },
              1,
            );
            store.close();
          });
          expect(terminal.status).toBe("completed");
          expect(state.calls.filter((call) => call.method === "media.attach_bytes")).toHaveLength(
            0,
          );
          expect(state.calls.filter((call) => call.method === "image.attach_bytes")).toHaveLength(
            1,
          );
          expect(state.submissions).toEqual([
            {
              session_id: "session-a",
              input_id: original!.input_id,
              text: "exact journal-only input",
              attachments: [
                { path: "/profile/cache/media/upload-1.mp4", mime: "video/mp4" },
                { path: "/profile/cache/images/upload-2.jpg", mime: "image/jpeg" },
              ],
            },
          ]);
        }),
      ).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 uses the configured profile selection without a model mutation", () =>
    Effect.gen(function* () {
      const { state, result, transition } = yield* runSelectionTurn({
        ...modelSelection,
        options: [{ id: "reasoningEffort", value: "default" }],
      });
      expect(transition).toEqual({ type: "apply_on_next_turn" });
      expect(result._tag).toBe("Success");
      expect(state.calls.some((call) => call.method === "session.mutate")).toBe(false);
      expect(state.submissions).toHaveLength(1);
    }).pipe(Effect.timeout("10 seconds")),
  );

  it.live("G3 rejects custom model and reasoning selections without a Gateway write", () =>
    Effect.gen(function* () {
      for (const selection of [
        { ...modelSelection, model: "switched" },
        {
          ...modelSelection,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      ]) {
        const { state, result, transition } = yield* runSelectionTurn(selection);
        expect(transition).toMatchObject({
          type: "reject",
          reason: expect.stringContaining("Use the configured Hermes profile defaults"),
        });
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "ProviderAdapterProtocolError",
            detail: expect.stringContaining("Use the configured Hermes profile defaults"),
          },
        });
        expect(state.calls.some((call) => call.method === "session.mutate")).toBe(false);
        expect(state.submissions).toEqual([]);
      }
    }).pipe(Effect.timeout("10 seconds")),
  );

  it("retires unresolved turns for a vanished Hermes session while preserving terminal turns", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-retire-"));
    cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const store = new HermesSessionStore(NodePath.join(directory, "sessions.sqlite3"));
    try {
      const identity = {
        threadId,
        profileId: "/profile",
        instanceId: "instance-a",
        principalId: "uid:1000",
        authorityEpoch: 4,
      };
      const reserved = store.reserve(identity);
      store.bind(threadId, reserved.requestId, "session-a");

      const doneTurn = store.reserveTextTurn({
        ...identity,
        sessionId: "session-a",
        runId: "run-1",
        attemptId: "attempt-1",
        text: "completed turn",
      });
      store.recordTextTurnReceipt(doneTurn.input_id, {
        admission_id: "adm-done",
        ref: { profile_id: "/profile", session_id: "session-a" },
        sequence: 1,
        status: "terminal",
        outcome: "completed",
        authority_epoch: 4,
        execution_generation: 1,
      });

      const stuckTurn = store.reserveTextTurn({
        ...identity,
        sessionId: "session-a",
        runId: "run-2",
        attemptId: "attempt-2",
        text: "stuck turn",
        image: {
          attachmentId: "img-1",
          filename: "pic.png",
          mime: "image/png",
          contentBase64: "AAECAw==",
        },
      });
      store.recordTextTurnReceipt(stuckTurn.input_id, {
        admission_id: "adm-stuck",
        ref: { profile_id: "/profile", session_id: "session-a" },
        sequence: 2,
        status: "started",
        outcome: null,
        authority_epoch: 4,
        execution_generation: 1,
      });
      store.recordTextTurnInteraction(stuckTurn.input_id, "adm-stuck", {
        kind: "approval",
        prompt_id: "prompt-1",
        execution_generation: 1,
      });

      expect(() => store.reserveFresh(identity)).toThrow(/unresolved turn/);
      expect(
        store.retireMissingSessionTurns({
          threadId,
          sessionId: "session-a",
          profileId: identity.profileId,
          principalId: identity.principalId,
        }),
      ).toBe(1);
      expect(store.getTextTurnReceipt(doneTurn.input_id)?.status).toBe("terminal");
      expect(store.getTextTurnReceipt(stuckTurn.input_id)).toBeNull();
      expect(store.getPendingImages(stuckTurn.input_id)).toEqual([]);
      expect(store.reserveFresh(identity).sessionId).toBe("session-a");
    } finally {
      store.close();
    }
  });

  const setupReplacementSession = (
    seed: (args: {
      readonly store: HermesSessionStore;
      readonly state: ReturnType<typeof installSocket>;
      readonly identity: {
        readonly threadId: string;
        readonly profileId: string;
        readonly instanceId: string;
        readonly principalId: string;
        readonly authorityEpoch: number;
      };
    }) => void,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hermes-replace-"));
        cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
        const settings = configure(directory);
        const state = installSocket();
        state.nextSessionId = "session-b";

        const identity = {
          threadId,
          profileId: "/profile",
          instanceId: "instance-a",
          principalId: "uid:1000",
          authorityEpoch: 4,
        };
        const storePath = NodePath.join(directory, "state", "sessions.sqlite3");
        const store = new HermesSessionStore(storePath);
        try {
          const initial = store.reserve(identity);
          store.bind(threadId, initial.requestId, "session-a");
          seed({ store, state, identity });
        } finally {
          store.close();
        }

        const cwd = NodePath.join(directory, "work");
        const runtimePolicy = {
          cwd,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };
        const adapter = makeHermesAdapterV2({
          instanceId,
          settings,
          enableTextTurns: true,
        });
        const opened = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-replace"),
          modelSelection,
          runtimePolicy,
        });
        const result = yield* Effect.result(
          opened.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            forceNewNativeThread: true,
          }),
        );
        return { state, result, storePath, identity };
      }),
    ).pipe(Effect.timeout("10 seconds"));

  it.live(
    "reconciles a stale local receipt that is already terminal on Hermes before replacing a session",
    () =>
      Effect.gen(function* () {
        let inputId = "";
        const { state, result, storePath } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            const turn = store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-1",
              attemptId: "attempt-1",
              text: "show me rendering",
            });
            inputId = turn.input_id;
            store.recordTextTurnReceipt(turn.input_id, {
              admission_id: "adm-stale-terminal",
              ref: { profile_id: "/profile", session_id: "session-a" },
              sequence: 1,
              status: "started",
              outcome: null,
              authority_epoch: 4,
              execution_generation: 1,
            });
            state.admissions.set(turn.input_id, {
              admission: "adm-stale-terminal",
              ownerEpoch: 4,
              outcome: "failed",
              text: "failed on daemon",
            });
            state.resumePending = [];
          },
        );
        expect(result._tag).toBe("Success");
        if (result._tag === "Success") {
          expect(result.success.nativeThreadRef?.nativeId).toBe("session-b");
        }
        expect(state.calls.some((call) => call.method === "prompt.receipt")).toBe(true);
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(verifyStore.getTextTurnReceipt(inputId)?.status).toBe("terminal");
          expect(verifyStore.get(threadId)?.sessionId).toBe("session-b");
        } finally {
          verifyStore.close();
        }
      }),
  );

  it.live("resolves an unknown Hermes receipt before replacing a session", () =>
    Effect.gen(function* () {
      let inputId = "";
      const { state, result, storePath } = yield* setupReplacementSession(
        ({ store, state, identity }) => {
          const turn = store.reserveTextTurn({
            ...identity,
            sessionId: "session-a",
            runId: "run-1",
            attemptId: "attempt-1",
            text: "unknown turn",
          });
          inputId = turn.input_id;
          store.recordTextTurnReceipt(turn.input_id, {
            admission_id: "adm-unknown",
            ref: { profile_id: "/profile", session_id: "session-a" },
            sequence: 1,
            status: "started",
            outcome: null,
            authority_epoch: 4,
            execution_generation: 1,
          });
          state.admissions.set(turn.input_id, {
            admission: "adm-unknown",
            ownerEpoch: 4,
            outcome: "interrupted",
            text: "",
          });
          state.restartStatus = "unknown";
          state.resumePending = [];
        },
      );
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") {
        expect(result.success.nativeThreadRef?.nativeId).toBe("session-b");
      }
      expect(state.calls.some((call) => call.method === "prompt.resolve_unknown")).toBe(true);
      const verifyStore = new HermesSessionStore(storePath);
      try {
        expect(verifyStore.getTextTurnReceipt(inputId)?.status).toBe("terminal");
      } finally {
        verifyStore.close();
      }
    }),
  );

  it.live(
    "interrupts a started Hermes receipt from an older authority after restart before replacing a session",
    () =>
      Effect.gen(function* () {
        let inputId = "";
        const { state, result, storePath } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            const turn = store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-1",
              attemptId: "attempt-1",
              text: "pre-restart turn",
            });
            inputId = turn.input_id;
            store.recordTextTurnReceipt(turn.input_id, {
              admission_id: "adm-restarted",
              ref: { profile_id: "/profile", session_id: "session-a" },
              sequence: 1,
              status: "started",
              outcome: null,
              authority_epoch: 4,
              execution_generation: 1,
            });
            state.admissions.set(turn.input_id, {
              admission: "adm-restarted",
              ownerEpoch: 4,
              outcome: "interrupted",
              text: "",
            });
            state.setCurrentAuthority();
            state.restartStatus = "started";
            state.resumePending = [];
          },
        );
        expect(result._tag).toBe("Success");
        if (result._tag === "Success") {
          expect(result.success.nativeThreadRef?.nativeId).toBe("session-b");
        }
        expect(state.calls.some((call) => call.method === "session.interrupt")).toBe(true);
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(verifyStore.getTextTurnReceipt(inputId)?.status).toBe("terminal");
          expect(verifyStore.get(threadId)?.authorityEpoch).toBe(5);
        } finally {
          verifyStore.close();
        }
      }),
  );

  it.live(
    "discards an unsubmitted receipt-less turn that is absent from session.resume pending before replacing a session",
    () =>
      Effect.gen(function* () {
        const { result, storePath, identity } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-1",
              attemptId: "attempt-1",
              text: "never submitted",
            });
            state.resumePending = [];
          },
        );
        expect(result._tag).toBe("Success");
        if (result._tag === "Success") {
          expect(result.success.nativeThreadRef?.nativeId).toBe("session-b");
        }
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(
            verifyStore.getUnresolvedTextTurns({
              threadId,
              sessionId: "session-a",
              profileId: identity.profileId,
              principalId: identity.principalId,
            }),
          ).toEqual([]);
        } finally {
          verifyStore.close();
        }
      }),
  );

  it.live(
    "retires unresolved turns when session.resume reports the old Hermes session is missing",
    () =>
      Effect.gen(function* () {
        const { result, storePath } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            const turn = store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-1",
              attemptId: "attempt-1",
              text: "vanished session turn",
            });
            store.recordTextTurnReceipt(turn.input_id, {
              admission_id: "adm-vanished",
              ref: { profile_id: "/profile", session_id: "session-a" },
              sequence: 1,
              status: "started",
              outcome: null,
              authority_epoch: 4,
              execution_generation: 1,
            });
            state.resumeError = { code: -32004, message: "Session not found" };
          },
        );
        expect(result._tag).toBe("Success");
        if (result._tag === "Success") {
          expect(result.success.nativeThreadRef?.nativeId).toBe("session-b");
        }
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(verifyStore.get(threadId)?.sessionId).toBe("session-b");
        } finally {
          verifyStore.close();
        }
      }),
  );

  it.live(
    "keeps blocking replacement when the unresolved turn is genuinely still active on the same authority",
    () =>
      Effect.gen(function* () {
        const { state, result } = yield* setupReplacementSession(({ store, state, identity }) => {
          const turn = store.reserveTextTurn({
            ...identity,
            sessionId: "session-a",
            runId: "run-1",
            attemptId: "attempt-1",
            text: "still running",
          });
          store.recordTextTurnReceipt(turn.input_id, {
            admission_id: "adm-live",
            ref: { profile_id: "/profile", session_id: "session-a" },
            sequence: 1,
            status: "started",
            outcome: null,
            authority_epoch: 4,
            execution_generation: 1,
          });
          state.admissions.set(turn.input_id, {
            admission: "adm-live",
            ownerEpoch: 4,
            outcome: "completed",
            text: "still running",
          });
          state.receiptOverride = "started";
          state.resumePending = [];
        });
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(String(result.failure.cause)).toContain(
            "Cannot replace a Hermes session with an unresolved turn",
          );
        }
        expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
      }),
  );

  it.live(
    "keeps blocking replacement and does not retire turns when session.resume fails with a transient error",
    () =>
      Effect.gen(function* () {
        let inputId = "";
        const { state, result, storePath } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            const turn = store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-1",
              attemptId: "attempt-1",
              text: "turn during outage",
            });
            inputId = turn.input_id;
            store.recordTextTurnReceipt(turn.input_id, {
              admission_id: "adm-outage",
              ref: { profile_id: "/profile", session_id: "session-a" },
              sequence: 1,
              status: "started",
              outcome: null,
              authority_epoch: 4,
              execution_generation: 1,
            });
            state.resumeError = { code: -32603, message: "internal gateway error" };
          },
        );
        expect(result._tag).toBe("Failure");
        expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(verifyStore.getTextTurnReceipt(inputId)?.status).toBe("started");
        } finally {
          verifyStore.close();
        }
      }),
  );

  it.live(
    "keeps blocking replacement when a receipt-less turn is still pending as started on the same authority",
    () =>
      Effect.gen(function* () {
        let inputId = "";
        const { state, result, storePath } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            const turn = store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-1",
              attemptId: "attempt-1",
              text: "live pending turn without local receipt",
            });
            inputId = turn.input_id;
            state.admissions.set(turn.input_id, {
              admission: "adm-live-pending",
              ownerEpoch: 4,
              outcome: "completed",
              text: "still running",
            });
            state.receiptOverride = "started";
            state.resumePending = [
              {
                input_id: turn.input_id,
                admission_id: "adm-live-pending",
                status: "started",
                outcome: null,
                sequence: 1,
                execution_generation: 1,
                ref: { profile_id: "/profile", session_id: "session-a" },
                authority_epoch: 4,
              },
            ];
          },
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(String(result.failure.cause)).toContain(
            "Cannot replace a Hermes session with an unresolved turn",
          );
        }
        expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(verifyStore.getTextTurnReceipt(inputId)?.status).toBe("started");
        } finally {
          verifyStore.close();
        }
      }),
  );

  it.live(
    "refuses to retire unresolved turns on non-domain or free-form session-not-found RPC errors",
    () =>
      Effect.gen(function* () {
        for (const resumeError of [
          { code: -32603, message: "Session not found" },
          { code: -32602, message: "Session not found" },
          { code: -32000, message: "could not verify whether session not found" },
        ]) {
          let inputId = "";
          const { state, result, storePath } = yield* setupReplacementSession(
            ({ store, state, identity }) => {
              const turn = store.reserveTextTurn({
                ...identity,
                sessionId: "session-a",
                runId: "run-non-domain-err",
                attemptId: "attempt-1",
                text: "turn during error",
              });
              inputId = turn.input_id;
              state.resumeError = resumeError;
            },
          );
          expect(result._tag).toBe("Failure");
          expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
          const verifyStore = new HermesSessionStore(storePath);
          try {
            expect(verifyStore.getTextTurnReceipt(inputId)).toBeNull();
            expect(
              verifyStore.getUnresolvedTextTurns({
                threadId,
                sessionId: "session-a",
                profileId: "/profile",
                principalId: "uid:1000",
              }),
            ).toHaveLength(1);
          } finally {
            verifyStore.close();
          }
        }
      }),
  );

  it.live("refuses to reconcile turns from a different instance at the same authority epoch", () =>
    Effect.gen(function* () {
      const { state, result, storePath } = yield* setupReplacementSession(
        ({ store, state, identity }) => {
          const updated = store.reserveFresh({ ...identity, authorityEpoch: 5 });
          store.bindFresh(threadId, updated.requestId, "session-a", "session-prev");
          store.reserveTextTurn({
            ...identity,
            authorityEpoch: 5,
            sessionId: "session-prev",
            runId: "run-same-epoch-other-instance",
            attemptId: "attempt-1",
            text: "turn on previous instance",
          });
          state.setCurrentAuthority();
          state.resumeError = { code: -32004, message: "Session not found" };
        },
      );
      expect(result._tag).toBe("Failure");
      expect(state.calls.some((call) => call.method === "session.resume")).toBe(false);
      expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
      const verifyStore = new HermesSessionStore(storePath);
      try {
        expect(
          verifyStore.getUnresolvedTextTurns({
            threadId,
            sessionId: "session-prev",
            profileId: "/profile",
            principalId: "uid:1000",
          }),
        ).toHaveLength(1);
      } finally {
        verifyStore.close();
      }
    }),
  );

  it.live(
    "refuses to discard a receipt-less turn when resume pending contains malformed entries",
    () =>
      Effect.gen(function* () {
        for (const malformedEntry of [
          { admission_id: "adm-no-input-id" },
          { input_id: "other" },
          {
            input_id: "other-turn",
            admission_id: "adm-wrong-session",
            ref: { session_id: "session-other", profile_id: "/profile" },
            authority_epoch: 1,
            execution_generation: 1,
            sequence: 1,
            status: "started",
            outcome: null,
          },
          {
            input_id: "other-turn",
            admission_id: "adm-wrong-profile",
            ref: { session_id: "session-a", profile_id: "/other-profile" },
            authority_epoch: 1,
            execution_generation: 1,
            sequence: 1,
            status: "started",
            outcome: null,
          },
        ]) {
          const { state, result, storePath } = yield* setupReplacementSession(
            ({ store, state, identity }) => {
              store.reserveTextTurn({
                ...identity,
                sessionId: "session-a",
                runId: "run-malformed-pending",
                attemptId: "attempt-1",
                text: "unsubmitted or lost turn",
              });
              state.resumePending = [malformedEntry as never];
            },
          );
          expect(result._tag).toBe("Failure");
          expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
          const verifyStore = new HermesSessionStore(storePath);
          try {
            expect(
              verifyStore.getUnresolvedTextTurns({
                threadId,
                sessionId: "session-a",
                profileId: "/profile",
                principalId: "uid:1000",
              }),
            ).toHaveLength(1);
          } finally {
            verifyStore.close();
          }
        }
      }),
  );

  it.live(
    "does not persist an unverified terminal receipt from session.resume when prompt.receipt fails",
    () =>
      Effect.gen(function* () {
        let inputId = "";
        const { state, result, storePath } = yield* setupReplacementSession(
          ({ store, state, identity }) => {
            const turn = store.reserveTextTurn({
              ...identity,
              sessionId: "session-a",
              runId: "run-unverified-terminal",
              attemptId: "attempt-1",
              text: "claimed terminal on resume",
            });
            inputId = turn.input_id;
            state.resumePending = [
              {
                admission_id: "adm-unverified",
                input_id: turn.input_id,
                ref: { profile_id: "/profile", session_id: "session-a" },
                sequence: 1,
                status: "terminal",
                outcome: "completed",
                authority_epoch: 4,
                execution_generation: 1,
              },
            ];
            state.receiptOverride = "unavailable";
          },
        );
        expect(result._tag).toBe("Failure");
        expect(state.calls.some((call) => call.method === "session.create")).toBe(false);
        const verifyStore = new HermesSessionStore(storePath);
        try {
          expect(verifyStore.getTextTurnReceipt(inputId)).toBeNull();
          expect(
            verifyStore.getUnresolvedTextTurns({
              threadId,
              sessionId: "session-a",
              profileId: "/profile",
              principalId: "uid:1000",
            }),
          ).toHaveLength(1);
        } finally {
          verifyStore.close();
        }
      }),
  );
});
