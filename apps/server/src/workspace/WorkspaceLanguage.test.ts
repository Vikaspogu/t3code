// oxlint-disable-next-line effecttsgo/node-builtin-import -- The process group fixture holds an actual inherited pipe.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  type HostPressure,
  type ProjectLanguageInput,
  type ProjectLanguageResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { vi } from "vite-plus/test";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as Protocol from "./WorkspaceLanguageProtocol.ts";
import { languageProcessOptions, ownLanguageProcess } from "./WorkspaceLanguageProcess.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspaceLanguage from "./WorkspaceLanguage.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const testLayer = (readPressure: Effect.Effect<HostPressure>) =>
  WorkspaceLanguage.layer.pipe(
    Layer.provide(
      Layer.succeed(HostResources.HostResources, {
        pressure: Stream.never,
        readPressure,
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 4,
          totalMemoryBytes: 16 * 1024 ** 3,
          availableMemoryBytes: 12 * 1024 ** 3,
        }),
      }),
    ),
    Layer.provide(
      ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NativeTelemetryClient.layerTest(),
            DesktopTelemetryReceiver.layerTest(),
            ResourceAttribution.layer,
          ),
        ),
      ),
    ),
    Layer.provide(WorkspaceFileSystem.layer),
    Layer.provide(
      Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
        contains: () => Effect.succeed(true),
        assertContains: (cwd) =>
          cwd.endsWith("unknown")
            ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
            : Effect.void,
      }),
    ),
    Layer.provide(WorkspaceEntries.layer),
    Layer.provide(WorkspacePaths.layer),
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-language-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "" })),
  );

const layerTest = testLayer(Effect.succeed(CALM_HOST_PRESSURE));

const fixture = Effect.fn("fixture")(function* (field: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-Language-" });
  yield* fs.writeFileString(
    path.join(cwd, "tsconfig.json"),
    '{"compilerOptions":{"strict":true,"types":[]}}',
  );
  yield* fs.writeFileString(
    path.join(cwd, "MiXeD.ts"),
    `export type Result = {bucket:string; status:string; priority:number; ${field}:boolean}; export const MyFunction = () => 32;`,
  );
  yield* fs.writeFileString(path.join(cwd, "Main.ts"), "export {};");
  const input = {
    cwd,
    relativePath: "Main.ts",
    action: "diagnostics",
    documentId: "first",
    version: 1,
    keepOpen: true,
    contents:
      'import type { Result } from "./MiXeD";\nfunction make(): Result { return {bucket:"done", priority:42, } }\nmake();',
  } satisfies ProjectLanguageInput;
  return input;
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceLanguage", (it) => {
  it.effect(
    "uses unsaved edits and the exact worktree for diagnostics, completions and navigation",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceLanguage.WorkspaceLanguage;
        const input = yield* fixture("hasUnseenCompletion");
        const other = yield* fixture("remoteOnly");
        const first = yield* service.request(input, "local");
        expect(first.diagnostics?.[0]?.message).toContain("status, hasUnseenCompletion");
        const { contents, ...cached } = input;
        expect(yield* service.request(cached, "local")).toEqual(first);
        expect((yield* service.request(cached, "remote")).unavailable).toBe("stale");
        expect((yield* service.request({ ...cached, version: 2 }, "local")).unavailable).toBe(
          "stale",
        );
        expect(
          (yield* service.request({ ...cached, relativePath: "MiXeD.ts" }, "local")).unavailable,
        ).toBe("stale");
        expect(
          (yield* service.request({ ...cached, documentId: "another" }, "local")).unavailable,
        ).toBe("busy");
        const second = yield* service.request(other, "local");
        expect(second.diagnostics?.[0]?.message).toContain("status, remoteOnly");
        const position = { line: 1, character: contents.split("\n")[1]!.indexOf(" }") };
        const suggestions = yield* service.request(
          { ...input, action: "completion", position },
          "local",
        );
        expect(suggestions.completions?.map((s) => s.label)).toEqual(
          expect.arrayContaining(["status", "hasUnseenCompletion"]),
        );
        const result = { line: 1, character: 18 };
        const hover = yield* service.request(
          { ...cached, action: "hover", position: result },
          "local",
        );
        expect(hover.hover).toContain("Result");
        const definition = yield* service.request(
          { ...input, action: "definition", position: result },
          "local",
        );
        expect(definition.locations?.[0]?.relativePath).toBe("MiXeD.ts");
        const exported = yield* service.request(
          {
            ...input,
            relativePath: "MiXeD.ts",
            documentId: "type-owner",
            contents:
              "export type Result = {bucket:string; status:string; priority:number; hasUnseenCompletion:boolean};",
            action: "rename",
            newName: "Renamed",
            position: { line: 0, character: 14 },
          },
          "local",
        );
        expect(exported).toEqual({ version: 1, unavailable: "multiple-files" });
        const complete = {
          ...input,
          version: 2,
          contents: input.contents.replace(
            "priority:42,",
            'priority:42,status:"ok",hasUnseenCompletion:true,',
          ),
        };
        expect((yield* service.request(complete, "local")).diagnostics).toEqual([]);
        expect((yield* service.request(input, "local")).unavailable).toBe("stale");
        expect((yield* service.request({ ...input, version: 2 }, "local")).unavailable).toBe(
          "stale",
        );
        expect(
          (yield* service.request({ ...input, documentId: "second" }, "local")).unavailable,
        ).toBe("busy");
        expect((yield* service.request(input, "remote")).diagnostics).toEqual(first.diagnostics);
        const symbol = { line: 1, character: 10 };
        const references = yield* service.request(
          { ...complete, action: "references", position: symbol },
          "local",
        );
        expect(references.locations?.length).toBe(2);
        const rename = yield* service.request(
          { ...complete, action: "rename", position: symbol, newName: "build" },
          "local",
        );
        expect(rename.edits?.map((e) => e.newText)).toEqual(["build", "build"]);
        expect(
          (yield* service.request({ ...complete, action: "format" }, "local")).edits?.length,
        ).toBeGreaterThan(0);
      }),
  );

  it.effect(
    "requires independent approval and never shares dirty files with disk-only agent requests",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceLanguage.WorkspaceLanguage;
        const input = yield* fixture("hasUnseenCompletion");
        const query = { relativePath: "Main.ts", action: "diagnostics" } as const;
        let approved = false;
        const fromDisk = service.requestFromDisk(query, input.cwd, (root, language) =>
          Effect.sync(() => approved && root === input.cwd && language === "typescript"),
        );
        expect((yield* fromDisk).unavailable).toBe("inactive");
        yield* service.request({ ...input, keepOpen: false }, "mobile");
        expect((yield* fromDisk).unavailable).toBe("inactive");
        yield* service.request(input, "human");
        expect((yield* fromDisk).unavailable).toBe("inactive");
        approved = true;
        expect((yield* fromDisk).diagnostics).toEqual([]);
        const fixes = yield* service.request(
          {
            ...input,
            version: 2,
            contents: input.contents + "\nMyFunction();",
            action: "quickFix",
            position: { line: 3, character: 1 },
          },
          "human",
        );
        expect(fixes.fixes?.[0]?.edits.some((edit) => edit.newText.includes("MyFunction"))).toBe(
          true,
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(input.cwd, input.relativePath);
        yield* fs.remove(file);
        yield* service.request({ ...input, action: "close", version: 2, contents: "" }, "human");
        yield* fs.writeFileString(file, "export {};");
        expect((yield* service.request(input, "human")).unavailable).toBe("stale");
        approved = false;
        expect((yield* fromDisk).unavailable).toBe("inactive");
      }),
  );

  it.effect("scopes Ansible approval to canonical paths within the worktree", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceLanguage.WorkspaceLanguage;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(root, "ansible", "checkout");
      yield* fs.makeDirectory(path.join(cwd, "playbooks"), { recursive: true });
      const file = path.join(cwd, "playbooks", "deploy.yml");
      yield* fs.writeFileString(file, "");
      yield* fs.writeFileString(path.join(cwd, "values.yml"), "");
      expect((yield* service.resolveTarget(cwd, "values.yml"))?.language).toBe("yaml");
      expect((yield* service.resolveTarget(cwd, "playbooks/deploy.yml"))?.language).toBe("ansible");
      if (symlinksSupported) {
        yield* fs.symlink(file, path.join(cwd, "alias.yml"));
        expect(yield* service.resolveTarget(cwd, "alias.yml")).toBeNull();
      }
    }),
  );

  it.effect("rejects unknown roots and escaping paths before looking for a tool", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceLanguage.WorkspaceLanguage;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = yield* fixture("hasUnseenCompletion");
      const unknown = path.join(input.cwd, "unknown");
      yield* fs.makeDirectory(unknown);
      yield* fs.writeFileString(path.join(unknown, "Main.ts"), "");
      const paths = [
        { ...input, cwd: unknown },
        { ...input, relativePath: "../Main.ts" },
        { ...input, relativePath: path.join(input.cwd, "Main.ts") },
      ];
      if (symlinksSupported) {
        const outside = yield* fixture("external");
        yield* fs.symlink(path.join(outside.cwd, "Main.ts"), path.join(input.cwd, "link.ts"));
        paths.push({ ...input, relativePath: "link.ts" });
      }
      for (const request of paths)
        expect((yield* service.request(request, "human")).unavailable).toBe("outside-workspace");
      const home = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(input.cwd, "~"));
      yield* fs.writeFileString(path.join(input.cwd, "~", "large.ts"), " ".repeat(1024 * 1024 + 1));
      const oversized = yield* service
        .requestFromDisk({ relativePath: "./~/large.ts", action: "diagnostics" }, input.cwd, () =>
          Effect.succeed(true),
        )
        .pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      expect(oversized.unavailable).toBe("unsupported");
      yield* fs.writeFileString(path.join(input.cwd, "plain.py"), "");
      expect(
        (yield* service.request({ ...input, relativePath: "plain.py" }, "human")).unavailable,
      ).toBe("missing");
    }),
  );
});

it.effect("limits language processes and releases idle editor access", () =>
  Effect.gen(function* () {
    const service = yield* WorkspaceLanguage.WorkspaceLanguage;
    const input = yield* fixture("hasUnseenCompletion");
    for (let i = 0; i < 8; i++) {
      const reply = yield* service.request(input, String(i));
      expect(reply.unavailable).toBeUndefined();
    }
    expect((yield* service.request(input, "overflow")).unavailable).toBe("busy");
    yield* TestClock.adjust("61 seconds");
    const { contents: _contents, ...cached } = input;
    expect((yield* service.request(cached, "0")).unavailable).toBe("stale");
    expect(
      (yield* service.requestFromDisk(
        { relativePath: input.relativePath, action: "diagnostics" },
        input.cwd,
        () => Effect.succeed(false),
      )).unavailable,
    ).toBe("inactive");
    expect((yield* service.request(input, "overflow")).unavailable).toBeUndefined();
  }).pipe(Effect.provide(layerTest)),
);

function fakeServer(
  onRequest: (input: ProjectLanguageInput, signal: AbortSignal) => Promise<ProjectLanguageResult>,
) {
  let open = false;
  let disposed = false;
  const closed = Promise.withResolvers<void>();
  return {
    pid: undefined,
    initialize: async () => {},
    request: async (
      input: ProjectLanguageInput,
      _file: string,
      _language: string,
      signal: AbortSignal,
    ) => {
      open = input.keepOpen === true;
      return await Promise.race([
        onRequest(input, signal),
        closed.promise.then(() => ({ version: input.version, hover: "late reply" })),
      ]);
    },
    hasEditor: () => open,
    closeDocument: async () => {
      open = false;
    },
    isClosed: () => disposed,
    dispose: async () => {
      disposed = true;
      closed.resolve();
    },
  };
}

it.effect("reclaims busy agent slots before an editor starts, without leaking late replies", () =>
  Effect.gen(function* () {
    const service = yield* WorkspaceLanguage.WorkspaceLanguage;
    const first = yield* fixture("first");
    const second = yield* fixture("second");
    const agents = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const teardown = Promise.withResolvers<void>();
    const exiting = Promise.withResolvers<void>();
    let started = 0;
    let running = 0;
    let peak = 0;
    using launch = vi.spyOn(Protocol, "start").mockImplementation(() => {
      peak = Math.max(peak, ++running);
      const stall = launch.mock.calls.length === 8;
      const worker = fakeServer(async (input) => {
        if (input.keepOpen || started >= 2) return { version: 1 };
        agents[started++]!.resolve();
        return await new Promise<ProjectLanguageResult>(() => {});
      });
      return {
        ...worker,
        dispose: async () => {
          if (stall) {
            exiting.resolve();
            await teardown.promise;
          }
          await worker.dispose();
          running--;
        },
      };
    });
    const query = { relativePath: "Main.ts", action: "diagnostics" } as const;
    const disk = (root: string) => service.requestFromDisk(query, root, () => Effect.succeed(true));
    for (let i = 0; i < 6; i++)
      expect((yield* service.request(first, String(i))).unavailable).toBeUndefined();
    const a = yield* Effect.forkChild(disk(first.cwd));
    yield* Effect.promise(() => agents[0]!.promise);
    const b = yield* Effect.forkChild(disk(second.cwd));
    yield* Effect.promise(() => agents[1]!.promise);
    expect((yield* disk((yield* fixture("third")).cwd)).unavailable).toBe("busy");
    expect((yield* service.request(first, "6")).unavailable).toBeUndefined();
    expect(yield* Fiber.join(a)).toEqual({ version: 1, unavailable: "busy" });
    const blocked = yield* Effect.forkChild(service.request(first, "7"));
    try {
      yield* Effect.promise(() => exiting.promise);
      yield* TestClock.adjust("2 seconds");
      expect((yield* Fiber.join(blocked)).unavailable).toBe("busy");
      expect(launch).toHaveBeenCalledTimes(9);
    } finally {
      teardown.resolve();
    }
    expect(yield* Fiber.join(b)).toEqual({ version: 1, unavailable: "busy" });
    expect((yield* service.request(first, "7")).unavailable).toBeUndefined();
    expect((yield* service.request(first, "8")).unavailable).toBe("busy");
    expect(peak).toBe(8);
    expect(launch).toHaveBeenCalledTimes(10);
    yield* service.disconnect("7");
    expect((yield* disk(first.cwd)).unavailable).toBeUndefined();
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stops disconnected sessions and avoids restarting under pressure or failed initialization",
  () => {
    let memory: HostPressure["memory"] = "none";
    return Effect.gen(function* () {
      const service = yield* WorkspaceLanguage.WorkspaceLanguage;
      const input = yield* fixture("first");
      const worker = () => fakeServer(async () => ({ version: 1 }));
      const first = worker();
      using launch = vi
        .spyOn(Protocol, "start")
        .mockReturnValueOnce(first)
        .mockImplementationOnce(() => ({
          ...worker(),
          initialize: async () => {
            throw new Error("missing component");
          },
        }))
        .mockImplementation(worker);
      expect((yield* service.request(input, "one")).unavailable).toBeUndefined();
      yield* service.disconnect("one");
      expect(first.isClosed()).toBe(true);
      expect((yield* service.request(input, "one")).unavailable).toBe("stale");
      expect((yield* service.request(input, "two")).unavailable).toBe("failed");
      expect((yield* service.request(input, "two")).unavailable).toBe("failed");
      expect(launch).toHaveBeenCalledTimes(2);
      yield* TestClock.adjust("11 seconds");
      expect((yield* service.request(input, "two")).unavailable).toBeUndefined();
      memory = "severe";
      yield* TestClock.adjust("2 seconds");
      expect((yield* service.request(input, "three")).unavailable).toBe("busy");
      expect(launch).toHaveBeenCalledTimes(3);
      memory = "none";
      yield* TestClock.adjust("2 seconds");
      expect((yield* service.request(input, "three")).unavailable).toBeUndefined();
      expect(launch).toHaveBeenCalledTimes(4);
    }).pipe(Effect.provide(testLayer(Effect.sync(() => ({ ...CALM_HOST_PRESSURE, memory })))));
  },
);

it("terminates a helper retaining the server pipe when the parent exits", async () => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "-e",
      `
    const { spawn }=require("node:child_process");
    const helper=spawn(process.execPath,["-e","new MessageChannel().port1.on('message',()=>{}); process.stdout.write('ready');"],{stdio:["inherit","inherit","ignore"]});
    helper.unref();
    ${languageProcessOptions.detached ? "process.exit(0);" : "process.stdin.resume();"}
  `,
    ],
    { ...languageProcessOptions, stdio: ["pipe", "pipe", "ignore"] },
  );
  const stop = ownLanguageProcess(child);
  const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const end = new Promise<void>((resolve) => child.stdout.once("end", () => resolve()));
  try {
    const data = await new Promise<Buffer>((resolve) => child.stdout.once("data", resolve));
    expect(String(data)).toBe("ready");
    if (languageProcessOptions.detached) await exit;
    expect(child.stdout.readableEnded).toBe(false);
    await stop();
    await end;
  } finally {
    child.stdin.end();
  }
});

it.effect("cancels a timed-out hover without discarding the editor or a concurrent query", () =>
  Effect.gen(function* () {
    const service = yield* WorkspaceLanguage.WorkspaceLanguage;
    const input = yield* fixture("first");
    const started = Promise.withResolvers<AbortSignal>();
    const worker = fakeServer(async (doc, signal) => {
      if (doc.action !== "hover") return { version: doc.version, diagnostics: [] };
      started.resolve(signal);
      return await new Promise<ProjectLanguageResult>((resolve) =>
        signal.addEventListener(
          "abort",
          () => resolve({ version: doc.version, unavailable: "stale" }),
          { once: true },
        ),
      );
    });
    using launch = vi.spyOn(Protocol, "start").mockReturnValue(worker);
    const pending = yield* Effect.forkChild(
      service.request({ ...input, action: "hover", position: { line: 0, character: 0 } }, "one"),
    );
    const signal = yield* Effect.promise(() => started.promise);
    const { contents: _contents, ...cached } = input;
    expect((yield* service.request(cached, "one")).diagnostics).toEqual([]);
    yield* TestClock.adjust("6 seconds");
    expect((yield* Fiber.join(pending)).unavailable).toBe("failed");
    expect(signal.aborted).toBe(true);
    expect((yield* service.request(cached, "one")).diagnostics).toEqual([]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(worker.isClosed()).toBe(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("filters server-internal references and drops disk replies if access changes", () =>
  Effect.gen(function* () {
    const service = yield* WorkspaceLanguage.WorkspaceLanguage;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(config.secretsDir, { recursive: true });
    yield* fs.writeFileString(path.join(config.secretsDir, "hidden.ts"), "");
    yield* fs.writeFileString(path.join(config.stateDir, "allowed.ts"), "export {};");
    const position = { line: 0, character: 0 };
    const range = { start: position, end: position };
    const visible = { relativePath: "allowed.ts", range };
    const hidden = { relativePath: "secrets/hidden.ts", range };
    let authorized = true;
    using _launch = vi.spyOn(Protocol, "start").mockImplementation(() =>
      fakeServer(async (input) => {
        if (!input.keepOpen) authorized = false;
        return { version: input.version, locations: [visible, hidden] };
      }),
    );
    const query = { relativePath: visible.relativePath, action: "references", position } as const;
    const reply = yield* service.request(
      {
        ...query,
        version: 1,
        contents: "export {};",
        documentId: "editor",
        cwd: config.stateDir,
        keepOpen: true,
      },
      "connection",
    );
    expect(reply.locations).toEqual([visible]);
    const disk = yield* service.requestFromDisk(query, config.stateDir, () =>
      Effect.succeed(authorized),
    );
    expect(disk).toEqual({ version: 1, unavailable: "inactive" });
  }).pipe(Effect.provide(layerTest)),
);
