import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import {
  acquireInstance,
  reopenInstance,
  type Instance,
} from "./application/instance.ts";
import { Application } from "./application/runtime.ts";
import {
  BrowserRuntime,
  executable,
  sanitizeBrowserEnvironment,
} from "./browser/runtime.ts";
import { configuration, ROOT } from "./config.ts";
import { DesktopTray, openDirectory, showNativeError } from "./desktop/tray.ts";
import { Logger, redact } from "./log.ts";
import { isSea } from "./runtime/sea.ts";
import { Repository } from "./storage/repository.ts";
import { sleep, token } from "./utils.ts";
import { WebServer } from "./web/server.ts";

async function reopenWhenReady(dataDir: string, initial: Instance) {
  let current = initial;
  const deadline = Date.now() + 15000;
  const metaPath = join(dataDir, "instance.json");
  while (Date.now() < deadline) {
    if (current.origin && current.key) {
      try {
        await reopenInstance(current);
        return;
      } catch (err) {
        if (Date.now() + 300 >= deadline) throw err;
      }
    }
    await sleep(250);
    try {
      const parsed = JSON.parse(await readFile(metaPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        current = parsed as Instance;
      }
    } catch {}
  }
  await reopenInstance(current);
}

function equalSecret(a: unknown, b: string): boolean {
  return (
    typeof a === "string" &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

async function readSmallJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 4096) throw new Error("payload too large");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function startStandbyServer(onWake: () => void): Promise<{
  origin: string;
  key: string;
  close: () => Promise<void>;
}> {
  const key = token();
  let origin = "";
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const host = origin.slice(7);
        const path = new URL(req.url || "/", origin || "http://127.0.0.1")
          .pathname;
        if (
          req.method !== "POST" ||
          path !== "/api/reopen" ||
          req.headers.host !== host ||
          !/^application\/json(?:\s*;|$)/i.test(
            req.headers["content-type"] || "",
          )
        ) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        const body = await readSmallJson(req);
        if (!equalSecret(body?.key, key)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid key" }));
          return;
        }
        onWake();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        if (!res.headersSent) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "bad request" }));
        }
      }
    })();
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("待机服务监听失败");
  }
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    key,
    close: async () => {
      if (!server.listening) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function main() {
  sanitizeBrowserEnvironment();
  const version = process.versions.node.split(".").map(Number);
  if (version[0] < 24 || (version[0] === 24 && version[1] < 22))
    throw new Error("请安装 Node.js 24.22.0 或更高版本");
  const config = configuration();
  if (process.argv.includes("--check-startup")) {
    await executable(config.browserPath);
    console.log("Node.js 和浏览器已就绪");
    return;
  }
  const lock = await acquireInstance(config.dataDir);
  if (!lock.owned) {
    await reopenWhenReady(config.dataDir, lock.instance);
    return;
  }

  const wantTray =
    !process.argv.includes("--no-tray") &&
    (isSea() || process.argv.includes("--tray")) &&
    (process.platform === "win32" || process.platform === "darwin");

  let repo: Repository | undefined;
  let tray: DesktopTray | undefined;
  let quitRequested = false;
  let sigints = 0;
  let activeOpen: (() => void) | undefined;
  let activeExit: ((force: boolean) => void) | undefined;

  const onSigint = () => {
    sigints++;
    quitRequested = true;
    activeExit?.(sigints > 1);
  };
  const onSigterm = () => {
    quitRequested = true;
    activeExit?.(true);
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    const logger = new Logger(config.logsDir);
    repo = new Repository(config.dataDir);

    if (wantTray) {
      try {
        tray = await DesktopTray.start({
          onOpen: () => activeOpen?.(),
          onOpenData: () =>
            tray
              ? tray.openDirectory(config.dataDir)
              : openDirectory(config.dataDir),
          onOpenLogs: () =>
            tray
              ? tray.openDirectory(config.logsDir)
              : openDirectory(config.logsDir),
          onExit: () => {
            quitRequested = true;
            activeExit?.(true);
          },
          onError: (err) => logger.log(err, "warn", "系统托盘"),
        });
      } catch (err) {
        logger.log(
          `系统托盘初始化失败，已切换为直接运行模式：${redact(err)}`,
          "warn",
        );
      }
    }

    let launchedOnce = false;
    while (!quitRequested) {
      let browser: BrowserRuntime | undefined;
      let server: WebServer | undefined;
      let app: Application | undefined;
      let browserClosedByUser = false;

      try {
        const sessionConfig = launchedOnce
          ? configuration(config.root, config.dataDir)
          : config;
        const launchAbort = new AbortController();
        activeExit = () => launchAbort.abort();
        tray?.setStatus("正在启动工作台…");
        browser = await BrowserRuntime.launch(
          logger,
          sessionConfig.browserPath,
          join(sessionConfig.dataDir, "browser-profile"),
          launchAbort.signal,
        );
        if (quitRequested) break;
        app = new Application(repo, browser, sessionConfig, logger);
        if (tray) app.autoExitOnDisconnect = false;
        server = new WebServer(app);
        const url = await server.start();
        if (quitRequested) break;

        let opening: Promise<void> | undefined;
        const openWorkbench = () =>
          (opening ??= (async () => {
            if (browser!.management && !browser!.management.closed) {
              await browser!.focusManagement();
              return;
            }
            if (browser!.browser.closed)
              throw new Error("管理窗口已关闭，服务正在退出");
            const freshUrl = server!.reissueBootstrap();
            await browser!.openManagement(freshUrl);
          })().finally(() => {
            opening = undefined;
          }));

        server.reopen = openWorkbench;

        const exiting = new Promise<void>((resolve) => {
          if (app!.exited) resolve();
          else app!.once("exit", resolve);
        });

        activeOpen = () => {
          void openWorkbench().catch((err) =>
            logger.log(err, "warn", "打开工作台"),
          );
        };
        activeExit = (force) => app!.exit(force);

        const syncTrayStatus = () => {
          tray?.setStatus(String(app!.view.status || "就绪"));
        };
        app.on("change", syncTrayStatus);

        const offDisconnected = browser.browser.cdp.disconnected.on(() => {
          if (!app!.exitRequested) {
            browserClosedByUser = true;
            app!.exit(true);
          }
        });

        let offManagement = () => {};
        try {
          const management = await browser.openManagement(url);
          launchedOnce = true;
          await lock.publish(server.origin, server.reopenKey);
          if (!tray) {
            // Without a tray, closing the management page is the lifecycle boundary;
            // business popups never own shutdown.
            offManagement = management.onClose.on(() => app!.exit(true));
            if (management.closed || browser.browser.closed) app!.exit(true);
          } else {
            syncTrayStatus();
            if (browser.browser.closed) {
              browserClosedByUser = true;
              app!.exit(true);
            }
          }
          await exiting;
          await app.settled();
        } finally {
          offManagement();
          offDisconnected();
          app.off("change", syncTrayStatus);
          activeOpen = undefined;
          activeExit = undefined;
        }
      } catch (err) {
        if (quitRequested) break;
        if (!tray || !launchedOnce) throw err;
        logger.log(err, "error", "重新打开工作台失败");
        await showNativeError("Course Pilot 无法打开工作台", redact(err));
        browserClosedByUser = true;
      } finally {
        activeExit = undefined;
        try {
          await server?.close();
        } finally {
          await browser?.close().catch((err) => logger.log(err, "warn"));
        }
      }

      if (!tray || quitRequested || !browserClosedByUser) break;

      let standby: Awaited<ReturnType<typeof startStandbyServer>> | undefined;
      try {
        let wake!: () => void;
        const woken = new Promise<void>((resolve) => {
          wake = resolve;
        });
        activeOpen = wake;
        activeExit = () => {
          quitRequested = true;
          wake();
        };
        standby = await startStandbyServer(wake);
        await lock.publish(standby.origin, standby.key);
        tray.setStatus("待机（点击打开工作台）");
        await woken;
      } finally {
        activeOpen = undefined;
        activeExit = undefined;
        await standby?.close().catch(() => {});
      }
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    try {
      await tray?.close();
    } finally {
      try {
        repo?.close();
      } finally {
        await lock.close();
      }
    }
  }
}

main().catch(async (e) => {
  const message = redact(e);
  try {
    new Logger(join(ROOT, "logs")).log(e, "error", "启动失败");
  } catch {
    console.error(message);
  }
  process.exitCode = 1;
  if (
    isSea() &&
    !process.argv.includes("--check-startup") &&
    !process.argv.includes("--no-tray")
  ) {
    await showNativeError("Course Pilot 启动失败", message);
  }
});
