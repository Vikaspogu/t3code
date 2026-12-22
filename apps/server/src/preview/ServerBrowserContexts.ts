// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns Playwright resources and their idle timer outside the Effect runtime.
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, BrowserType, CDPSession, Page } from "playwright-core";

import { sandboxDisabled } from "./PreviewBrowserHost.ts";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

const CPU_BROWSER_ARGS = ["--disable-gpu"] as const;
const NVIDIA_EGL_BROWSER_ARGS = [
  "--use-gl=angle",
  "--use-angle=gl-egl",
  "--enable-gpu-rasterization",
  "--ignore-gpu-blocklist",
] as const;
const NVIDIA_DEVICE_NAME = /^nvidia\d+$/;
const GPU_VERIFY_TIMEOUT_MS = 5_000;

interface BrowserFileSystem extends Pick<typeof NodeFSP, "mkdir" | "rm"> {
  readonly access: (path: string, mode?: number) => Promise<void>;
  readonly readdir: (path: string) => Promise<string[]>;
}

const canReadWrite = (fs: BrowserFileSystem, filePath: string) =>
  fs.access(filePath, NodeFS.constants.R_OK | NodeFS.constants.W_OK).then(
    () => true,
    () => false,
  );

// ponytail: probes Linux NVIDIA EGL only; extend to DRM/Mesa only if headless AMD/Intel hosts need hardware rasterization without matching software llvmpipe.
const hasLinuxNvidiaDevice = async (platform: NodeJS.Platform, fs: BrowserFileSystem) => {
  if (platform !== "linux" || !(await canReadWrite(fs, "/dev/nvidiactl"))) return false;
  const entries = await fs.readdir("/dev").catch(() => []);
  const accessible = await Promise.all(
    entries
      .filter((name) => NVIDIA_DEVICE_NAME.test(name))
      .map((name) => canReadWrite(fs, NodePath.join("/dev", name))),
  );
  return accessible.some(Boolean);
};

const isTargetOpen = (target: Browser | BrowserContext) =>
  "isConnected" in target ? target.isConnected() : !target.isClosed();

const closeLaunchedTarget = async (target: Browser | BrowserContext) => {
  const owner = "newBrowserCDPSession" in target ? target : (target.browser() ?? target);
  try {
    await owner.close();
  } catch (cause) {
    if (!(cause instanceof Error && cause.name === "TargetClosedError") || isTargetOpen(target)) {
      throw cause;
    }
  }
};
const hasActiveNvidiaGpu = async (target: Browser | BrowserContext) => {
  const browser = "newBrowserCDPSession" in target ? target : target.browser();
  if (!browser) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const check = (async () => {
    const session = await browser.newBrowserCDPSession();
    try {
      if (finished) return false;
      const { gpu } = await session.send("SystemInfo.getInfo");
      const aux: Readonly<Record<string, unknown>> | undefined = gpu.auxAttributes;
      const renderer = typeof aux?.glRenderer === "string" ? aux.glRenderer : "";
      const compositing = gpu.featureStatus?.gpu_compositing ?? "";
      const software =
        Boolean(aux?.softwareRendering) || /swiftshader|swangle|llvmpipe|softpipe/i.test(renderer);
      return compositing.startsWith("enabled") && !software && /nvidia/i.test(renderer);
    } finally {
      await session.detach().catch(constVoid);
    }
  })().catch(() => false);
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), GPU_VERIFY_TIMEOUT_MS);
  });
  try {
    return (await Promise.race([check, timeout])) && isTargetOpen(target);
  } finally {
    finished = true;
    clearTimeout(timer);
  }
};

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

/** Playwright's in-process object behind a client one. A Playwright update may move what it holds. */
const implOf = <Impl>(client: Browser | BrowserContext | Page) => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: { readonly toImpl?: (client: unknown) => Impl | undefined };
  };
  return connection?.toImpl?.(client);
};

// The headless shell binds no BadgeService for service workers and kills the renderer of a
// worker that calls navigator.setAppBadge. Playwright resumes each worker itself, so the stub
// can only go in ahead of that resume through its in-process session; without it nothing is stubbed.
const stubWorkerBadges = (client: Browser | BrowserContext) => {
  const impl = implOf<{
    readonly _session?: CdpSession;
    readonly _browser?: { readonly _session?: CdpSession };
  }>(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(constVoid);
      }
      return send(method, params);
    };
    return session;
  };
};

interface Options {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  /**
   * A path that starts `executable`, such as one that moves Chrome out of the server's cgroup.
   * Released after the whole launch call, since Playwright retries the same path after a glibc race.
   */
  readonly launcher?: (
    executable: string,
  ) => Promise<{ readonly path: string; readonly release: () => Promise<void> } | undefined>;
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
  /** Names Chrome in the browser's own user agent, which is all a service worker ever sends. */
  readonly chrome: { readonly version: string; readonly platform: NodeJS.Platform };
  /** Closes the shared browser once it has held no context for this long. */
  readonly idleBrowserMs?: number;
  readonly onContextClose?: (context: BrowserContext) => void;
  readonly browserType?: Pick<BrowserType, "launch" | "launchPersistentContext">;
  readonly fs?: BrowserFileSystem;
}

const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

// Chrome froze its user agent apart from the major version.
const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
  win32: "Windows NT 10.0; Win64; x64",
};

const chromeToken = (major: string) => `Chrome/${major}.0.0.0`;

const chromeUserAgent = (chrome: Options["chrome"]) => {
  const major = /^\d+/.exec(chrome.version)?.[0];
  const system = UA_SYSTEMS[chrome.platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${chromeToken(major)} Safari/537.36`
    : null;
};

/** Change user agent and Sec-CH-UA together; sites block mismatches. */
const chromeIdentity = (
  browser: { readonly product: string; readonly userAgent: string },
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release: string },
) => {
  // A launch that already named Chrome in the user agent still reports the headless product.
  const version = /^(?:Headless)?Chrome\/((\d+)[\d.]*)/.exec(browser.product);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  const brands = (names: (version: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ];
  return {
    userAgent: browser.userAgent.replace(/HeadlessChrome\/[\d.]+/, chromeToken(major)),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? "Unknown",
      platformVersion: host.platform === "linux" ? host.release : "",
      architecture: host.arch.startsWith("arm") ? "arm" : "x86",
      bitness: host.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
};

export const presentAsChrome = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
) => {
  const browser = await cdp.send("Browser.getVersion");
  const identity = chromeIdentity(browser, { ...host, release: NodeOS.release() });
  if (identity) await cdp.send("Emulation.setUserAgentOverride", identity);
};

const previewPermissions = new WeakMap<BrowserContext, Promise<void>>();

/**
 * Chromium drops a context's overrides when the session that set them detaches, and a later grant
 * replaces the whole set, so one context-long session grants both at once. Loopback only, as on
 * desktop: Playwright's `local-network-access` would also grant LAN, which the desktop denies.
 */
export const grantPreviewPermissions = (context: BrowserContext, page: Page) => {
  let granted = previewPermissions.get(context);
  if (!granted) {
    granted = setPreviewPermissions(context, page);
    previewPermissions.set(context, granted);
    void granted.catch(() => previewPermissions.delete(context));
  }
  return granted;
};

const pageBrowserContextId = async (context: BrowserContext, page: Page) => {
  const pageSession = await context.newCDPSession(page);
  try {
    const { targetInfo } = await pageSession.send("Target.getTargetInfo");
    return targetInfo.browserContextId;
  } finally {
    await pageSession.detach().catch(constVoid);
  }
};

const setPreviewPermissions = async (context: BrowserContext, page: Page) => {
  const browser = context.browser();
  if (!browser) throw new Error("The preview context has no browser.");
  const browserContextId = await pageBrowserContextId(context, page);
  // Registered before the session exists, so a close during its creation still detaches it.
  let session: CDPSession | undefined;
  let closed = false;
  context.once("close", () => {
    closed = true;
    void session?.detach().catch(constVoid);
  });
  const created = await browser.newBrowserCDPSession();
  session = created;
  try {
    if (closed) throw new Error("The preview context closed.");
    await created.send("Browser.grantPermissions", {
      ...(browserContextId ? { browserContextId } : {}),
      permissions: ["clipboardSanitizedWrite", "loopbackNetwork"],
    });
  } catch (cause) {
    await created.detach().catch(constVoid);
    throw cause;
  }
};

/**
 * Stops and starts the frames of a headless page by hiding it like a background tab, so its timers
 * and sockets go on. Chromium counts the focus emulation Playwright turns on for each page as
 * someone watching it, and only the session that turned it on can turn it off. Without that session
 * the page paints on.
 */
export const pagePainting = async (page: Page) => {
  const session = implOf<{
    readonly delegate?: { readonly _mainFrameSession?: { readonly _client?: CdpSession } };
  }>(page)?.delegate?._mainFrameSession?._client;
  const target = (await session?.send("Browser.getWindowForTarget").catch(constVoid)) as
    | { readonly windowId: number }
    | undefined;
  if (!session || !target) return undefined;
  const { windowId } = target;
  const emulateFocus = (enabled: boolean) =>
    session.send("Emulation.setFocusEmulationEnabled", { enabled }).catch(constVoid);
  const setWindow = (windowState: "normal" | "minimized") =>
    session.send("Browser.setWindowBounds", { windowId, bounds: { windowState } }).catch(constVoid);
  let fullscreen = false;
  // The commands leave at once, so whatever the caller sends next finds the page as it asked.
  return (painting: boolean) => {
    if (painting) {
      if (!fullscreen) void setWindow("normal");
      void emulateFocus(true);
      return;
    }
    fullscreen = false;
    void emulateFocus(false);
    void setWindow("minimized");
    // Chromium does not minimize a page in fullscreen, and "normal" would take it out of that.
    void session.send("Browser.getWindowBounds", { windowId }).then((window) => {
      const { bounds } = window as { readonly bounds: { readonly windowState?: string } };
      fullscreen = bounds.windowState === "fullscreen";
    }, constVoid);
  };
};

export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly clearing = new Map<string, Promise<void>>();
  private browser: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSharedContexts = 0;
  private gpuAvailable: Promise<boolean> | undefined;
  private gpuDisabled = false;

  constructor(options: Options) {
    this.options = options;
  }

  private chromium() {
    return this.options.browserType ?? loadPlaywright().chromium;
  }

  private fs() {
    return this.options.fs ?? NodeFSP;
  }

  private async shouldUseGpu() {
    if (this.gpuDisabled) return false;
    this.gpuAvailable ??= hasLinuxNvidiaDevice(this.options.chrome.platform, this.fs());
    return (await this.gpuAvailable) && !this.gpuDisabled;
  }

  private browserLaunchOptions(env: NodeJS.ProcessEnv, useGpu: boolean) {
    // A page's override never reaches its workers, so the browser itself must name Chrome.
    const userAgent = chromeUserAgent(this.options.chrome);
    return {
      env,
      args: [
        ...(useGpu ? NVIDIA_EGL_BROWSER_ARGS : CPU_BROWSER_ARGS),
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      ],
      ignoreDefaultArgs: ["--enable-automation"],
      headless: true,
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled(env),
    };
  }

  private async launch<A extends Browser | BrowserContext>(
    executable: string,
    start: (executablePath: string) => Promise<A>,
    onDiagnosed?: () => void,
  ) {
    let release: (() => Promise<void>) | undefined;
    let launched: A;
    try {
      const launcher = await this.options.launcher?.(executable);
      release = launcher?.release;
      launched = await start(launcher?.path ?? executable);
    } catch (cause) {
      const diagnosed = await this.options.diagnose?.(executable, cause);
      if (diagnosed !== undefined) onDiagnosed?.();
      throw diagnosed ?? cause;
    } finally {
      await release?.().catch(constVoid);
    }
    if (!isTargetOpen(launched)) {
      throw new Error(
        "isConnected" in launched
          ? "The preview browser disconnected during startup."
          : "The preview browser context closed during startup.",
      );
    }
    return launched;
  }

  private async launchBrowser<A extends Browser | BrowserContext>(
    start: (
      options: ReturnType<ServerBrowserContexts["browserLaunchOptions"]>,
      executablePath: string,
    ) => Promise<A>,
  ) {
    const executable = await this.options.executable();
    const env = this.options.env ?? process.env;
    if (await this.shouldUseGpu()) {
      let hostFailure = false;
      let launched: A | undefined;
      try {
        launched = await this.launch(
          executable,
          (executablePath) => start(this.browserLaunchOptions(env, true), executablePath),
          () => {
            hostFailure = true;
          },
        );
      } catch (cause) {
        if (hostFailure || /sandboxing failed/i.test(String(cause))) throw cause;
        const fallback = await this.launch(executable, (executablePath) =>
          start(this.browserLaunchOptions(env, false), executablePath),
        );
        this.gpuDisabled = true;
        return fallback;
      }
      if (await hasActiveNvidiaGpu(launched)) return launched;
      await closeLaunchedTarget(launched);
      const fallback = await this.launch(executable, (executablePath) =>
        start(this.browserLaunchOptions(env, false), executablePath),
      );
      this.gpuDisabled = true;
      return fallback;
    }
    return this.launch(executable, (executablePath) =>
      start(this.browserLaunchOptions(env, false), executablePath),
    );
  }

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchBrowser((options, executablePath) =>
        this.chromium().launch({ ...options, executablePath }),
      ).then((browser) => {
        browser.on("disconnected", () => {
          if (this.browser === launched) this.browser = undefined;
        });
        if (!browser.isConnected()) {
          if (this.browser === launched) this.browser = undefined;
          throw new Error("The preview browser disconnected during startup.");
        }
        stubWorkerBadges(browser);
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async sharedContext(options?: Parameters<Browser["newContext"]>[0]) {
    clearTimeout(this.idleTimer);
    this.pendingSharedContexts++;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      context.on("close", () => this.retireWhenIdle(launched));
      return context;
    } finally {
      this.pendingSharedContexts--;
      this.retireWhenIdle(launched);
    }
  }

  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.pendingSharedContexts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private async retire(launched: Promise<Browser>) {
    const browser = await launched.catch(() => undefined);
    if (!browser || this.browser !== launched || this.pendingSharedContexts > 0) return;
    if (browser.contexts().length > 0) return;
    // Cleared first, so a request during the close launches a fresh browser.
    this.browser = undefined;
    await browser.close().catch(constVoid);
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const cached = this.contexts.get(key);
    if (cached) return cached;
    const cleared = this.clearing.get(key)?.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => {
        if (this.closing) throw new Error("The preview browser is closed.");
        return this.createContext(profileId, isolationKey);
      })
      .then(async (context) => {
        context.on("close", () => {
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          this.options.onContextClose?.(context);
        });
        if (context.isClosed()) {
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          throw new Error("The preview browser context closed during startup.");
        }
        for (const page of context.pages()) await page.close().catch(constVoid);
        if (this.closing) {
          await context.close().catch(constVoid);
          throw new Error("The preview browser is closed.");
        }
        return context;
      });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      return this.sharedContext(contextOptions);
    }
    const directory = this.profileDirectory(profileId);
    await this.fs().mkdir(directory, { recursive: true });
    const context = await this.launchBrowser((options, executablePath) => {
      return this.chromium().launchPersistentContext(directory, {
        ...options,
        ...contextOptions,
        executablePath,
      });
    });
    stubWorkerBadges(context);
    return context;
  }

  private profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  async scratchPage() {
    if (this.closing) throw new Error("The preview browser is closed.");
    const context = await this.sharedContext();
    try {
      const page = await context.newPage();
      page.once("close", () => void context.close().catch(constVoid));
      return page;
    } catch (cause) {
      await context.close().catch(constVoid);
      throw cause;
    }
  }

  async connectDesktopPage(endpoint: string) {
    const { chromium } = loadPlaywright();
    // Only a same-machine desktop backend gets the browser channel, so uploads can pass file paths.
    const browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (!page) {
      await browser.close().catch(constVoid);
      throw new Error("The desktop tab has no page.");
    }
    return { browser, page };
  }

  async clearProfile(profileId: string) {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = JSON.stringify([profileId, null]);
    const existing = this.clearing.get(key);
    if (existing) return existing;
    const clearing = (async () => {
      const pending = this.contexts.get(key);
      if (pending) {
        this.contexts.delete(key);
        const context = await pending.catch(() => undefined);
        await context?.close();
      }
      await this.fs().rm(this.profileDirectory(profileId), { recursive: true, force: true });
    })();
    this.clearing.set(key, clearing);
    try {
      await clearing;
    } finally {
      if (this.clearing.get(key) === clearing) this.clearing.delete(key);
    }
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    await Promise.allSettled([
      ...this.clearing.values(),
      ...[...this.contexts.values()].map(async (pending) => (await pending).close()),
    ]);
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(constVoid);
    this.contexts.clear();
  }
}
