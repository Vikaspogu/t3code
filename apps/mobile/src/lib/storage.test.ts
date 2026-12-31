import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  const values = new Map<string, string>();
  let preferencesJson: string | null = null;
  let preferencesUpdatedAt = 0;
  let loadPreferencesFails = false;
  let savePreferencesFails = false;
  return {
    clear: () => {
      values.clear();
      preferencesJson = null;
      preferencesUpdatedAt = 0;
      loadPreferencesFails = false;
      savePreferencesFails = false;
    },
    getStoredValue: (key: string) => values.get(key) ?? null,
    getPreferencesJson: () => preferencesJson,
    setPreferencesJson: (value: string, updatedAt: number) => {
      preferencesJson = value;
      preferencesUpdatedAt = updatedAt;
    },
    setDatabaseFailures: (load: boolean, save: boolean) => {
      loadPreferencesFails = load;
      savePreferencesFails = save;
    },
    getItemAsync: vi.fn((key: string) => Promise.resolve(values.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      values.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      values.delete(key);
      return Promise.resolve();
    }),
    database: {
      closeAsync: vi.fn(() => Promise.resolve()),
      execAsync: vi.fn(() => Promise.resolve()),
      withExclusiveTransactionAsync: vi.fn(
        (run: (transaction: { execAsync: () => Promise<void> }) => Promise<void>) =>
          run({ execAsync: () => Promise.resolve() }),
      ),
      getFirstAsync: vi.fn((sql: string) => {
        if (sql.includes("PRAGMA user_version")) {
          return Promise.resolve({ user_version: 1 });
        }
        if (loadPreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        return Promise.resolve(
          preferencesJson === null
            ? null
            : { payload: preferencesJson, updatedAt: preferencesUpdatedAt },
        );
      }),
      runAsync: vi.fn((_sql: string, payload?: unknown, updatedAt?: unknown) => {
        if (savePreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        if (typeof payload === "string") {
          preferencesJson = payload;
        }
        if (typeof updatedAt === "number") {
          preferencesUpdatedAt = updatedAt;
        }
        return Promise.resolve();
      }),
    },
  };
});

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: mocks.deleteItemAsync,
  getItemAsync: mocks.getItemAsync,
  setItemAsync: mocks.setItemAsync,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(() => Promise.resolve(mocks.database)),
}));

import * as MobileDatabase from "../persistence/mobile-database";
import * as MobilePreferences from "../persistence/mobile-preferences";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

// Provided per test, so each test gets a fresh store over the rows it sets up.
const PreferencesLayer = MobilePreferences.layer.pipe(
  Layer.provide(Layer.merge(MobileDatabase.layer, MobileSecureStorage.layer)),
);
const Store = MobilePreferences.MobilePreferencesStore;
const loadPreferences = Store.pipe(Effect.flatMap((store) => store.load));
const savePreferencesPatch = (patch: Partial<MobilePreferences.Preferences>) =>
  Store.pipe(Effect.flatMap((store) => store.savePatch(patch)));
const setSecureItem = (key: string, value: string) =>
  Effect.promise(() => mocks.setItemAsync(key, value));

function preferenceIoCalls() {
  const isPreferenceQuery = (sql: string) => sql.includes("client_preferences");
  return {
    selects: mocks.database.getFirstAsync.mock.calls.filter(([sql]) => isPreferenceQuery(sql))
      .length,
    upserts: mocks.database.runAsync.mock.calls.filter(([sql]) => isPreferenceQuery(sql)).length,
    secureStore: mocks.getItemAsync.mock.calls.length + mocks.deleteItemAsync.mock.calls.length,
  };
}

describe("mobile connection storage", () => {
  beforeEach(() => {
    mocks.clear();
    vi.clearAllMocks();
  });

  it.effect("distinguishes fresh setup from a previously paired, unpinned device", () =>
    Effect.gen(function* () {
      expect((yield* loadPreferences).openItemsEnvironmentId).toBeNull();
      yield* setSecureItem("t3code.connection-catalog.v1", "{}");
      expect((yield* loadPreferences).openItemsEnvironmentId).toBeNull();
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("returns empty openItemsEnvironmentId for a previously paired, unpinned device", () =>
    Effect.gen(function* () {
      yield* setSecureItem("t3code.connection-catalog.v1", "{}");
      expect(yield* loadPreferences).toEqual({});
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("never treats an unreadable Open items pin as a legacy combined list", () =>
    Effect.gen(function* () {
      yield* setSecureItem("t3code.preferences.open-items", '{"environmentId":42}');
      yield* savePreferencesPatch({ baseFontSize: 19 });
      expect(yield* loadPreferences).toEqual({
        baseFontSize: 19,
        openItemsPreferenceUnavailable: true,
      });
      const personal = EnvironmentId.make("personal");
      yield* savePreferencesPatch({ openItemsEnvironmentId: personal });
      expect(yield* loadPreferences).toEqual({
        baseFontSize: 19,
        openItemsEnvironmentId: personal,
      });
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("keeps the Open items pin across reloads and unrelated preference writes", () =>
    Effect.gen(function* () {
      const personal = EnvironmentId.make("personal");
      yield* savePreferencesPatch({ openItemsEnvironmentId: personal });
      yield* savePreferencesPatch({ baseFontSize: 19 });
      expect((yield* loadPreferences).openItemsEnvironmentId).toBe(personal);
      yield* savePreferencesPatch({ openItemsEnvironmentId: null, baseFontSize: 20 });
      expect((yield* loadPreferences).openItemsEnvironmentId).toBe(personal);
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect(
    "reads stored preferences once at launch and saves a settled toggle with one write",
    () =>
      Effect.gen(function* () {
        mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 17 }), 10);
        yield* setSecureItem("t3code.preferences", JSON.stringify({ baseFontSize: 19 }));

        const launch = yield* Effect.all(
          Array.from({ length: 5 }, () => loadPreferences),
          { concurrency: "unbounded" },
        );
        expect(launch).toEqual(
          Array.from({ length: 5 }, () => ({ baseFontSize: 17, openItemsEnvironmentId: null })),
        );
        yield* savePreferencesPatch({ threadListSettledShelfExpanded: true });

        expect(
          preferenceIoCalls(),
          "launch and a settled toggle redo preference reads or fallback deletes",
        ).toEqual({ selects: 1, upserts: 1, secureStore: 4 });
        const expected = {
          baseFontSize: 17,
          openItemsEnvironmentId: null,
          threadListSettledShelfExpanded: true,
        };
        expect(yield* loadPreferences).toEqual(expected);
        expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({
          baseFontSize: 17,
          threadListSettledShelfExpanded: true,
        });
      }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("reads a fresh install's empty preferences once and saves its first toggle once", () =>
    Effect.gen(function* () {
      const launch = yield* Effect.all(
        Array.from({ length: 5 }, () => loadPreferences),
        { concurrency: "unbounded" },
      );
      expect(launch).toEqual(Array.from({ length: 5 }, () => ({ openItemsEnvironmentId: null })));
      yield* savePreferencesPatch({
        threadListSettledShelfExpanded: true,
        threadArtifactsEnabled: true,
      });

      expect(
        preferenceIoCalls(),
        "a fresh launch and its first toggle redo empty preference reads or fallback deletes",
      ).toEqual({ selects: 1, upserts: 1, secureStore: 5 });
      expect(yield* loadPreferences).toEqual({
        openItemsEnvironmentId: null,
        threadListSettledShelfExpanded: true,
        threadArtifactsEnabled: true,
      });
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect(
    "recovers a save that fell back to secure storage instead of serving it from memory",
    () =>
      Effect.gen(function* () {
        mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 17 }), 10);
        yield* loadPreferences;
        mocks.setDatabaseFailures(false, true);
        yield* savePreferencesPatch({ baseFontSize: 19 });
        mocks.setDatabaseFailures(false, false);

        expect(yield* loadPreferences).toEqual({
          baseFontSize: 19,
          openItemsEnvironmentId: null,
        });
        expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 19 });
        expect(mocks.getStoredValue("t3code.preferences.fallback")).toBeNull();
        yield* savePreferencesPatch({ codeWordBreak: true });
        expect(yield* loadPreferences).toEqual({
          baseFontSize: 19,
          codeWordBreak: true,
          openItemsEnvironmentId: null,
        });
      }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("persists tab order locally and retains it when another preference changes", () =>
    Effect.gen(function* () {
      const navigationTabOrder = ["usage", "threads", "pullRequests"];
      const hiddenNavigationTabs = ["issues", "home", "openItems"];
      yield* savePreferencesPatch({
        navigationTabOrder,
        hiddenNavigationTabs,
        showLibraryTab: true,
      });
      yield* savePreferencesPatch({ baseFontSize: 19 });
      expect(yield* loadPreferences).toEqual({
        openItemsEnvironmentId: null,
        navigationTabOrder,
        hiddenNavigationTabs,
        showLibraryTab: true,
        baseFontSize: 19,
      });
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("falls back to secure storage when SQLite cannot save preferences", () =>
    Effect.gen(function* () {
      mocks.setDatabaseFailures(true, true);
      expect(yield* savePreferencesPatch({ baseFontSize: 19 })).toEqual({
        baseFontSize: 19,
        openItemsEnvironmentId: null,
        openItemsPreferenceUnavailable: true,
      });
      const fallback = JSON.parse(mocks.getStoredValue("t3code.preferences.fallback") ?? "") as {
        readonly payload: string;
        readonly updatedAt: number;
      };
      expect(JSON.parse(fallback.payload)).toEqual({ baseFontSize: 19 });
      expect(fallback.updatedAt).toEqual(expect.any(Number));
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("discards malformed saved views without discarding other preferences", () =>
    Effect.gen(function* () {
      const personal = {
        environmentId: "personal",
        views: [{ name: "Check later", source: "all", filter: "upcoming" }],
        reviewed: [{ id: "one", revision: "v1" }],
      };
      const validView = {
        id: "reviewing",
        name: "Review queue",
        environmentId: null,
        query: "bug",
        controls: { state: "open", involvement: "reviewing", filters: {}, sort: "updated" },
      } as const;
      const validIssueView = {
        id: "assigned",
        name: "Assigned",
        query: "",
        state: "open",
        involvement: "assigned",
        sort: "updated",
        labels: ["bug"],
        assignee: { login: "octocat", name: null },
      } as const;
      const projectIssueView = {
        ...validIssueView,
        id: "project-assigned",
        name: "Project assigned",
        projectId: "proj-1",
        projectEnvironmentId: "env-1",
      } as const;
      mocks.setPreferencesJson(
        JSON.stringify({
          baseFontSize: 17,
          openItemsInbox: [
            personal,
            { ...personal, environmentId: "" },
            { ...personal, views: [null] },
          ],
          pullRequestSavedViews: [
            validView,
            {
              ...validView,
              id: "invalid",
              name: "Broken",
              controls: { ...validView.controls, sort: "unknown" },
            },
          ],
          issueSavedViews: [
            validIssueView,
            projectIssueView,
            { ...validIssueView, id: "invalid", involvement: "x" },
            { ...validIssueView, id: "invalid-project", projectId: "" },
          ],
        }),
        10,
      );
      expect(yield* loadPreferences).toEqual({
        openItemsEnvironmentId: null,
        baseFontSize: 17,
        openItemsInbox: [personal],
        pullRequestSavedViews: [validView],
        issueSavedViews: [validIssueView, projectIssueView],
      });
    }).pipe(Effect.provide(PreferencesLayer)),
  );

  it.effect("keeps SQLite authoritative when stale legacy preferences remain", () =>
    Effect.gen(function* () {
      mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 21 }), 30);
      yield* setSecureItem("t3code.preferences", JSON.stringify({ baseFontSize: 19 }));

      expect(yield* loadPreferences).toEqual({
        baseFontSize: 21,
        openItemsEnvironmentId: null,
      });
      expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 21 });
    }).pipe(Effect.provide(PreferencesLayer)),
  );
});
