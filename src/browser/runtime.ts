import {
  Browser,
  ClearSiteDataError,
  findExecutable,
  getStartupDiagnostics,
  ProfileInUseError,
  type BrowserContext,
  type InputPolicy,
  type Tab,
  type TabScope as BrowserTabScope,
} from "stealthcdp";
import { createCommandGuard, READ_ONLY_BLOCKED_COMMANDS } from "stealthcdp/raw";
import { prepareProjectProfile } from "./profile.ts";
import { isSea } from "../runtime/sea.ts";
import type { Logger } from "../log.ts";
const loopback = (host: string) =>
  ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
    host.replace(/^\./, "").toLowerCase(),
  );
const LOOPBACK_DOMAINS = ["127.0.0.1", "localhost", "[::1]"];

export const FORBIDDEN_CDP = new Set([
  ...READ_ONLY_BLOCKED_COMMANDS,
  "Runtime.addBinding",
  "Console.enable",
]);
export const enforceSilentCdp = createCommandGuard({
  blocked: [...FORBIDDEN_CDP],
});
export const INPUT_POLICY: InputPolicy = {
  mode: "human",
  lateMoves: "skip",
};

/**
 * Windows Explorer (ShellExecute / Program Compatibility Assistant) injects
 * `__COMPAT_LAYER` (e.g. `DetectorsAppHealth`) on first launch of an executable.
 * If inherited by Chromium/Edge, the browser immediately exits with code 0 to
 * relaunch itself without compatibility shims, breaking the CDP pipe connection.
 */
export function sanitizeBrowserEnvironment(
  env: Record<string, string | undefined> = process.env,
) {
  if (process.platform !== "win32") return;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "__compat_layer") delete env[key];
  }
}

export async function executable(override?: string): Promise<string> {
  if (override) {
    try {
      return await findExecutable(override);
    } catch {
      throw new Error(
        "设置中的浏览器路径不存在，请检查 data/settings.json 的 browser.executable",
      );
    }
  }
  try {
    return await findExecutable(
      process.platform === "win32"
        ? { prefer: ["edge", "chrome", "chromium"], respectEnv: true }
        : undefined,
    );
  } catch {
    throw new Error("未找到浏览器，请安装 Microsoft Edge 或 Google Chrome");
  }
}
export class BrowserRuntime {
  readonly browser: Browser;
  readonly context: BrowserContext;
  private readonly logger: Logger;
  private startupTab?: Tab;
  private windowRevealed = false;
  management?: Tab;
  readonly retained = new Set<Tab>();
  private origins = new Set([
    "https://www.mylearning.cn",
    "https://center.mylearning.cn",
    "https://kc.zhixueyun.com",
    "https://cms.mylearning.cn",
    "https://www.ctexpert.cn",
    "https://ctexpert.cn",
  ]);
  private unsubscribeErrors: () => void;
  private constructor(browser: Browser, logger: Logger) {
    this.browser = browser;
    this.context = browser.defaultContext;
    this.logger = logger;
    // Capture only the launch tab, before any business scopes create their tabs.
    this.startupTab = this.context.tabs.find(
      (tab) =>
        !tab.closed &&
        tab.url === "about:blank" &&
        !browser.targetInfo.get(tab.id)?.openerId,
    );
    this.unsubscribeErrors = browser.errors.on((error) =>
      logger.log(error, "warn"),
    );
  }
  static async launch(
    logger: Logger,
    path?: string,
    profileDirectory?: string,
    signal?: AbortSignal,
  ) {
    sanitizeBrowserEnvironment();
    try {
      const browser = await Browser.launch({
        executablePath: await executable(path),
        userDataDir: profileDirectory,
        prepareProfile: prepareProjectProfile,
        inputPolicy: INPUT_POLICY,
        beforeSend: enforceSilentCdp,
        headless: false,
        detached: false,
        supervised: false,
        transport: "pipe",
        signal,
        timeout: 30000,
        preset: "agent",
        windowSize: { width: 1366, height: 900 },
        args: [
          "--disable-background-timer-throttling",
          "--disable-extensions",
          "--disable-sync",
          "--profile-directory=Default",
          "--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC,msForceBrowserSignIn,msImplicitSignin,msEdgeOnRampFRE",
        ],
      });
      return new BrowserRuntime(browser, logger);
    } catch (error) {
      const diagnostics = getStartupDiagnostics(error);
      if (diagnostics) {
        const proc = diagnostics.process;
        logger.log(
          `浏览器启动失败（阶段：${diagnostics.stage}，耗时 ${Math.round(diagnostics.elapsedMs)}ms` +
            (proc
              ? `，进程 ${proc.pid ?? "未知"}${proc.exited ? ` 已退出 code=${proc.exitCode} signal=${proc.signal}` : ""}`
              : "") +
            "）",
          "error",
        );
      }
      if (error instanceof ProfileInUseError)
        logger.log(
          `浏览器配置目录正被占用：${error.profile}，请先关闭已打开的项目浏览器窗口`,
          "error",
        );
      throw error;
    }
  }
  static fromBrowser(browser: Browser, logger: Logger) {
    return new BrowserRuntime(browser, logger);
  }
  note(url: string) {
    try {
      const u = new URL(url);
      if (["http:", "https:"].includes(u.protocol) && !loopback(u.hostname))
        this.origins.add(u.origin);
    } catch {}
  }
  takeStartupTab() {
    const startup = this.startupTab;
    this.startupTab = undefined;
    return startup && !startup.closed ? startup : undefined;
  }
  returnStartupTab(tab: Tab) {
    // Sequential work before the workbench opens reuses the launch tab.
    if (!this.management && !this.retained.has(tab) && !tab.closed)
      this.startupTab = tab;
  }
  async ensureWindowVisible(tab: Tab) {
    if (process.platform !== "win32" || !this.browser.process || tab.closed)
      return;
    try {
      const bounds = await tab.windowBounds();
      if (bounds.windowState === "minimized") {
        await tab.windowBounds(
          { windowState: "normal" },
          { waitForState: true, timeout: 3000 },
        );
      } else if (
        !isSea() &&
        !this.windowRevealed &&
        bounds.windowState === "normal"
      ) {
        // In dev mode (unbundled stealthcdp), stealthcdp spawns headful Edge
        // with `windowsHide: true` (SW_HIDE); toggling minimized -> normal
        // once forces Chromium to show the Win32 window.
        await tab.windowBounds(
          { windowState: "minimized" },
          { waitForState: true, timeout: 3000 },
        );
        await tab.windowBounds(
          { windowState: "normal" },
          { waitForState: true, timeout: 3000 },
        );
      }
      this.windowRevealed = true;
    } catch {}
  }
  async focusManagement() {
    if (!this.management || this.management.closed) return;
    await this.ensureWindowVisible(this.management);
    await this.management.bringToFront();
  }
  async openManagement(url: string) {
    const reused = this.takeStartupTab();
    const tab = reused || (await this.context.newTab());
    try {
      await tab.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await this.ensureWindowVisible(tab);
      await tab.bringToFront();
      this.management = tab;
      return tab;
    } catch (error) {
      if (reused) this.returnStartupTab(reused);
      else await tab.close().catch(() => {});
      throw error;
    }
  }
  scope(signal: AbortSignal) {
    return new TabScope(this, signal);
  }
  async clearPlatform(signal?: AbortSignal) {
    signal?.throwIfAborted();
    // Close platform pages first; they must not repopulate storage during invalidation.
    const closing = this.context.tabScope();
    const liveTabs = this.context.tabs.filter((tab) => !tab.closed);
    // Keep at least one blank/local tab alive when management isn't open so Chrome doesn't exit.
    const keeper =
      this.management ||
      liveTabs.find((tab) => tab.url.startsWith("http://127.0.0.1:")) ||
      (liveTabs.length === 1 && liveTabs[0].url === "about:blank"
        ? liveTabs[0]
        : undefined);
    for (const tab of liveTabs)
      if (tab !== keeper && !tab.url.startsWith("http://127.0.0.1:")) {
        this.note(tab.url);
        for (const origin of tab.origins) this.note(origin);
        closing.adopt(tab);
      }
    await closing.close({ timeout: 30000, signal });
    this.retained.clear();
    signal?.throwIfAborted();
    try {
      return await this.context.clearSiteData({
        allKnown: true,
        origins: [...this.origins],
        excludeDomains: LOOPBACK_DOMAINS,
        // Closing business tabs discarded their sessionStorage. Do not use its
        // history-based matching on the reused local management page.
        types: [
          "cookies",
          "localStorage",
          "indexedDB",
          "cacheStorage",
          "serviceWorkers",
        ],
        openTabs: "close",
        timeout: 30000,
        signal,
      });
    } catch (error) {
      if (error instanceof ClearSiteDataError)
        this.logger.log(
          `平台会话清理未完成：已处理 ${error.result.tabs.length} 个页面、${error.result.origins.length} 个站点、${error.result.cookies.length} 条 Cookie`,
          "warn",
        );
      throw error;
    }
  }
  async close() {
    this.unsubscribeErrors();
    await this.browser.close();
  }
}
export class TabScope {
  readonly runtime: BrowserRuntime;
  readonly signal: AbortSignal;
  private readonly pages: BrowserTabScope;
  private readonly borrowed = new Set<Tab>();
  private startup?: Tab;
  private closing?: Promise<void>;
  private readonly abortListener: () => void;
  constructor(runtime: BrowserRuntime, signal: AbortSignal) {
    this.runtime = runtime;
    this.signal = signal;
    this.pages = runtime.context.tabScope();
    this.abortListener = () => {
      void this.close().catch(() => {});
    };
    if (signal.aborted) void this.close().catch(() => {});
    else signal.addEventListener("abort", this.abortListener, { once: true });
  }
  get tabs(): Tab[] {
    return [...this.pages.tabs, ...this.borrowed].filter((tab) => !tab.closed);
  }
  get navigated() {
    return this.pages.navigated;
  }
  async open(url?: string, timeout = 30000) {
    this.signal.throwIfAborted();
    if (this.pages.closed) throw new Error("任务页面作用域已关闭");
    if (url) this.runtime.note(url);
    const options = {
      timeout,
      signal: this.signal,
      waitUntil: "domcontentloaded" as const,
    };
    try {
      const tab = this.runtime.management
        ? undefined
        : this.runtime.takeStartupTab();
      if (!tab) return await this.pages.newTab(url, options);
      this.pages.borrow(tab);
      this.borrowed.add(tab);
      this.startup = tab;
      if (url) await tab.goto(url, options);
      return tab;
    } catch (error) {
      this.signal.throwIfAborted();
      throw error;
    }
  }
  retain(tab: Tab) {
    if (!this.tabs.includes(tab)) throw new Error("标签不属于当前任务");
    // Preserve the review page while still owning any popups it opens this round.
    this.pages.borrow(tab);
    this.borrowed.add(tab);
    if (!this.runtime.retained.has(tab)) {
      this.runtime.retained.add(tab);
      tab.onClose.on(() => {
        this.runtime.retained.delete(tab);
      });
    }
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.signal.removeEventListener("abort", this.abortListener);
      try {
        await this.pages.close();
      } finally {
        if (this.startup) this.runtime.returnStartupTab(this.startup);
        this.borrowed.clear();
      }
    })());
  }
}
