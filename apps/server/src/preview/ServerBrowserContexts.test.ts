// oxlint-disable effecttsgo/global-timers -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeEvents from "node:events";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import type { Browser, BrowserContext, BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = {
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  access: vi.fn<(path: string, mode?: number) => Promise<void>>(),
  readdir: vi.fn<(path: string) => Promise<string[]>>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
};

const nvidiaGpuInfo = {
  devices: [],
  driverBugWorkarounds: [],
  videoDecoding: [],
  videoEncoding: [],
  auxAttributes: {
    glRenderer: "ANGLE (NVIDIA Corporation, NVIDIA RTX PRO 6000, OpenGL ES 3.2)",
  },
  featureStatus: { gpu_compositing: "enabled" },
};

const swiftShaderGpuInfo = {
  devices: [],
  driverBugWorkarounds: [],
  videoDecoding: [],
  videoEncoding: [],
  auxAttributes: {
    glRenderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver-5.0.0)",
  },
  featureStatus: { gpu_compositing: "disabled_software" },
};

const makeCdpSession = (gpu = nvidiaGpuInfo) => ({
  send: vi.fn(async (method: string) => {
    if (method === "SystemInfo.getInfo") {
      return { gpu, modelName: "", modelVersion: "", commandLine: "" };
    }
    throw new Error(`Unexpected CDP call: ${method}`);
  }),
  detach: vi.fn(async () => {}),
});

const makeContext = (gpu = nvidiaGpuInfo) => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  const session = makeCdpSession(gpu);
  const close = vi.fn(async () => {
    if (!closed) {
      closed = true;
      events.emit("close");
    }
  });
  const browserOwner = {
    newBrowserCDPSession: vi.fn(async () => session),
    close,
  };
  return {
    session,
    browserOwner,
    browser: () => browserOwner,
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    pages: vi.fn(() => []),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    isClosed: () => closed,
    close,
  };
};

const makeBrowser = (gpu = nvidiaGpuInfo) => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  const session = makeCdpSession(gpu);
  let connected = true;
  return {
    created: contexts,
    session,
    isConnected: () => connected,
    newBrowserCDPSession: vi.fn(async () => session),
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async () => {
      const context = makeContext(gpu);
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      if (connected) {
        connected = false;
        events.emit("disconnected");
      }
    }),
  };
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
  chrome: { version: "157.0.8103.78", platform: "linux" as NodeJS.Platform },
  browserType: {
    launch: launches.launch,
    launchPersistentContext: launches.persistent,
  },
  fs: {
    access: launches.access,
    readdir: launches.readdir,
    mkdir: launches.mkdir,
    rm: launches.rm,
  },
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  return {
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({ path: `${executable}-launcher`, release })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.access.mockReset();
  launches.access.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
  launches.readdir.mockReset();
  launches.readdir.mockResolvedValue([]);
  launches.mkdir.mockClear();
  launches.rm.mockClear();
});

describe("ServerBrowserContexts", () => {
  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.scratchPage();
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    expect(release).toHaveBeenCalledTimes(2);
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.created[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("close waits for an in-flight profile clear to finish", async () => {
    vi.useFakeTimers();
    try {
      launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
      const pool = new ServerBrowserContexts(options());
      await pool.contextFor("work-team");
      const order: string[] = [];
      launches.rm.mockImplementationOnce(async () => {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- fake timer, advanced below; lets close() settle first if it does not wait for the clear
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("removed");
      });
      const clearing = pool.clearProfile("work-team");
      const closing = pool.close().then(() => order.push("closed"));
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([clearing, closing]);
      expect(order).toEqual(["removed", "closed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never launches a profile queued behind a clear once the pool is closing", async () => {
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work-team");
    const clearing = pool.clearProfile("work-team");
    const reopening = pool.contextFor("work-team");
    const closing = pool.close();
    await expect(reopening).rejects.toThrow("The preview browser is closed.");
    await Promise.all([clearing, closing]);
    expect(configuration.executable).toHaveBeenCalledOnce();
    expect(launches.mkdir).toHaveBeenCalledOnce();
    expect(launches.persistent).toHaveBeenCalledOnce();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });

  it("verifies active NVIDIA EGL rendering on any /dev/nvidiaN and falls back in a fresh launcher scope", async () => {
    const present = new Set(["/dev/nvidiactl", "/dev/nvidia1"]);
    launches.readdir.mockResolvedValue(["null", "nvidiactl", "nvidia1"]);
    launches.access.mockImplementation(async (filePath) => {
      if (!present.has(filePath)) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
    });
    const active = makeBrowser(nvidiaGpuInfo);
    launches.launch.mockResolvedValueOnce(active as unknown as Browser);
    const gpuPool = new ServerBrowserContexts(options());
    const gpuCtx = await gpuPool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(1);
    expect(launches.launch.mock.calls[0]?.[0]?.args).toEqual(
      expect.arrayContaining([
        "--use-gl=angle",
        "--use-angle=gl-egl",
        "--enable-gpu-rasterization",
        "--ignore-gpu-blocklist",
      ]),
    );
    expect(active.session.detach).toHaveBeenCalledTimes(1);
    await gpuCtx.close();
    await gpuPool.close();

    let scopes = 0;
    const releases: ReturnType<typeof vi.fn>[] = [];
    const degradedShared = makeBrowser(swiftShaderGpuInfo);
    const cpuShared = makeBrowser(swiftShaderGpuInfo);
    launches.launch
      .mockResolvedValueOnce(degradedShared as unknown as Browser)
      .mockResolvedValueOnce(cpuShared as unknown as Browser);
    launches.persistent.mockResolvedValueOnce(
      makeContext(swiftShaderGpuInfo) as unknown as BrowserContext,
    );
    const fallbackPool = new ServerBrowserContexts({
      ...options(),
      launcher: vi.fn(async (executable: string) => {
        const release = vi.fn(async () => {});
        releases.push(release);
        return { path: `${executable}-scope-${++scopes}`, release };
      }),
    });
    const fallbackCtx = await fallbackPool.contextFor("default", "agent");
    expect(degradedShared.close).toHaveBeenCalledTimes(1);
    expect(launches.launch).toHaveBeenCalledTimes(3);
    expect(launches.launch.mock.calls[1]?.[0]?.executablePath).toBe("/test/chromium-scope-1");
    expect(launches.launch.mock.calls[2]?.[0]).toMatchObject({
      executablePath: "/test/chromium-scope-2",
      chromiumSandbox: true,
      args: expect.arrayContaining(["--disable-gpu"]),
    });
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(releases[1]).toHaveBeenCalledTimes(1);
    const persistent = await fallbackPool.contextFor("work");
    expect(launches.persistent).toHaveBeenCalledTimes(1);
    expect(launches.persistent.mock.calls[0]?.[1]?.args).toContain("--disable-gpu");
    await persistent.close();
    await fallbackCtx.close();
    await fallbackPool.close();

    const degradedPersistent = makeContext(swiftShaderGpuInfo);
    const cpuPersistent = makeContext(swiftShaderGpuInfo);
    launches.persistent
      .mockResolvedValueOnce(degradedPersistent as unknown as BrowserContext)
      .mockResolvedValueOnce(cpuPersistent as unknown as BrowserContext);
    const persistentPool = new ServerBrowserContexts(options());
    const workCtx = await persistentPool.contextFor("work");
    expect(degradedPersistent.close).toHaveBeenCalledTimes(1);
    expect(launches.persistent).toHaveBeenCalledTimes(3);
    expect(launches.persistent.mock.calls[2]?.[1]?.args).toContain("--disable-gpu");
    await workCtx.close();
    await persistentPool.close();
  });

  it("keeps GPU enabled after a transient failure where CPU fallback also fails", async () => {
    launches.readdir.mockResolvedValue(["nvidiactl", "nvidia0"]);
    launches.access.mockResolvedValue(undefined);
    const degraded = makeBrowser(swiftShaderGpuInfo);
    const disconnectedFallback = makeBrowser(swiftShaderGpuInfo);
    const recovered = makeBrowser();
    let launchCall = 0;
    launches.launch
      .mockRejectedValueOnce(new Error("executable busy"))
      .mockRejectedValueOnce(new Error("executable busy"))
      .mockResolvedValueOnce(degraded as unknown as Browser)
      .mockResolvedValueOnce(disconnectedFallback as unknown as Browser)
      .mockResolvedValueOnce(recovered as unknown as Browser);
    const pool = new ServerBrowserContexts({
      ...options(),
      launcher: vi.fn(async (executable: string) => {
        const current = ++launchCall;
        return {
          path: executable,
          release: async () => {
            if (current === 4) await disconnectedFallback.close();
          },
        };
      }),
    });
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable busy");
    await expect(pool.contextFor("default", "agent")).rejects.toThrow(
      "The preview browser disconnected during startup.",
    );
    const ctx = await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(5);
    expect(launches.launch.mock.calls[2]?.[0]?.args).toContain("--use-angle=gl-egl");
    expect(launches.launch.mock.calls[3]?.[0]?.args).toContain("--disable-gpu");
    expect(launches.launch.mock.calls[4]?.[0]?.args).toContain("--use-angle=gl-egl");
    await ctx.close();
    await pool.close();
  });

  it("handles TargetClosedError on persistent teardown while propagating real close errors", async () => {
    launches.readdir.mockResolvedValue(["nvidiactl", "nvidia0"]);
    launches.access.mockResolvedValue(undefined);
    const crashedPersistent = makeContext(swiftShaderGpuInfo);
    crashedPersistent.browserOwner.newBrowserCDPSession.mockImplementationOnce(async () => {
      await crashedPersistent.close();
      crashedPersistent.close.mockRejectedValueOnce(
        Object.assign(new Error("Target page, context or browser has been closed"), {
          name: "TargetClosedError",
        }),
      );
      throw Object.assign(new Error("Target page, context or browser has been closed"), {
        name: "TargetClosedError",
      });
    });
    const cpuPersistent = makeContext(swiftShaderGpuInfo);
    launches.persistent
      .mockResolvedValueOnce(crashedPersistent as unknown as BrowserContext)
      .mockResolvedValueOnce(cpuPersistent as unknown as BrowserContext);
    const pool = new ServerBrowserContexts(options());
    const work = await pool.contextFor("work");
    expect(crashedPersistent.close).toHaveBeenCalledTimes(2);
    expect(launches.persistent).toHaveBeenCalledTimes(2);
    expect(launches.persistent.mock.calls[1]?.[1]?.args).toContain("--disable-gpu");
    await work.close();
    await pool.close();

    const stuckPersistent = makeContext(swiftShaderGpuInfo);
    stuckPersistent.close.mockRejectedValueOnce(new Error("profile still locked"));
    launches.persistent.mockResolvedValueOnce(stuckPersistent as unknown as BrowserContext);
    const stuckPool = new ServerBrowserContexts(options());
    await expect(stuckPool.contextFor("work")).rejects.toThrow("profile still locked");
    expect(launches.persistent).toHaveBeenCalledTimes(3);
    await stuckPool.close();
  });

  it("does not retry host or sandbox failures when Linux NVIDIA EGL GPU flags are active", async () => {
    launches.readdir.mockResolvedValue(["nvidiactl", "nvidia0"]);
    launches.access.mockResolvedValue(undefined);
    launches.launch.mockRejectedValue(new Error("Chromium sandboxing failed!"));
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
      "Chromium sandboxing failed!",
    );
    expect(launches.launch).toHaveBeenCalledTimes(1);
    expect(launches.launch.mock.calls[0]?.[0]).toMatchObject({ chromiumSandbox: true });
    await pool.close();
  });
});
