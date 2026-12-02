import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getSeaRawAsset, isSea } from "../runtime/sea.ts";

const execFileAsync = promisify(execFile);
const HELPER_PREFIX = "course-pilot-tray-";
const STALE_HELPER_MS = 60 * 60 * 1000;
const TRANSIENT_SPAWN = new Set(["EBUSY", "EACCES", "EPERM"]);

function powershellPath(): string {
  return join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

export function resolveMacosBundledTray(
  execPath = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const execDir = posix.dirname(execPath);
  const contentsDir = posix.dirname(execDir);
  const appDir = posix.dirname(contentsDir);
  if (
    posix.basename(execDir) !== "MacOS" ||
    posix.basename(contentsDir) !== "Contents" ||
    !appDir.endsWith(".app")
  ) {
    return undefined;
  }
  const helper = posix.join(contentsDir, "Helpers", "tray-macos");
  return exists(helper) ? helper : undefined;
}

async function spawnHelperWithRetry(
  executable: string,
  args: string[],
  stdio: ["pipe", "pipe", "pipe"] | ["pipe", "ignore", "ignore"],
) {
  const delays = [100, 200, 400, 800, 1200, 1500];
  for (let attempt = 0; ; attempt++) {
    const child = spawn(executable, args, {
      stdio,
      windowsHide: true,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off("error", onError);
          resolve();
        };
        const onError = (err: Error) => {
          child.off("spawn", onSpawn);
          reject(err);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
      return child;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code || "";
      if (!TRANSIENT_SPAWN.has(code) || attempt >= delays.length) throw error;
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
}

export interface TrayOptions {
  onOpen: () => void;
  onOpenData: () => void;
  onOpenLogs: () => void;
  onExit: () => void;
  onError?: (error: unknown) => void;
}

interface PreparedTrayCommand {
  executable: string;
  args: string[];
  tempDir?: string;
  cleanupOnReady: boolean;
}

async function sweepHelperDirs(root = tmpdir(), now = Date.now()) {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(HELPER_PREFIX)) continue;
    const dir = join(root, name);
    try {
      const info = await lstat(dir);
      if (!info.isDirectory() || now - info.mtimeMs < STALE_HELPER_MS) continue;
    } catch {
      continue;
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function devRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(
    here,
    import.meta.url.includes("/dist/") ? "../../.." : "../..",
  );
}

async function prepareTrayCommand(): Promise<PreparedTrayCommand> {
  if (process.platform === "win32") {
    const psArgs = [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-ExecutionPolicy",
      "RemoteSigned",
      "-File",
    ];
    if (isSea()) {
      void sweepHelperDirs();
      const script = getSeaRawAsset("desktop/tray-win.ps1");
      if (!script) throw new Error("内置托盘组件缺失");
      const tempDir = await mkdtemp(join(tmpdir(), HELPER_PREFIX));
      try {
        const scriptPath = join(tempDir, "tray-win.ps1");
        writeFileSync(scriptPath, script);
        const args = [...psArgs, scriptPath];
        const lightIcon = getSeaRawAsset("desktop/tray-light.ico");
        if (lightIcon) {
          const lightPath = join(tempDir, "tray-light.ico");
          writeFileSync(lightPath, lightIcon);
          args.push("-LightIcon", lightPath);
        }
        const darkIcon = getSeaRawAsset("desktop/tray-dark.ico");
        if (darkIcon) {
          const darkPath = join(tempDir, "tray-dark.ico");
          writeFileSync(darkPath, darkIcon);
          args.push("-DarkIcon", darkPath);
        }
        return {
          executable: powershellPath(),
          args,
          tempDir,
          cleanupOnReady: true,
        };
      } catch (error) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }

    const root = devRepoRoot();
    const scriptPath = join(root, "src", "desktop", "tray-win.ps1");
    const args = [...psArgs, scriptPath];
    const lightPath = join(root, "build", "release", "tmp", "tray-light.ico");
    const darkPath = join(root, "build", "release", "tmp", "tray-dark.ico");
    if (existsSync(lightPath)) args.push("-LightIcon", lightPath);
    if (existsSync(darkPath)) args.push("-DarkIcon", darkPath);
    return {
      executable: powershellPath(),
      args,
      cleanupOnReady: false,
    };
  }

  if (process.platform === "darwin") {
    const bundled = resolveMacosBundledTray();
    if (bundled) {
      return { executable: bundled, args: [], cleanupOnReady: false };
    }
    if (isSea()) throw new Error("应用包内托盘组件缺失");
    void sweepHelperDirs();
    const tempDir = await mkdtemp(join(tmpdir(), HELPER_PREFIX));
    try {
      const executable = join(tempDir, "tray-macos");
      const source = join(devRepoRoot(), "src", "desktop", "tray-macos.swift");
      await execFileAsync(
        "swiftc",
        ["-O", "-framework", "AppKit", source, "-o", executable],
        { timeout: 30000 },
      );
      chmodSync(executable, 0o700);
      return { executable, args: [], tempDir, cleanupOnReady: false };
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  throw new Error(`当前平台不支持系统托盘：${process.platform}`);
}

export class DesktopTray {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private tempDir?: string;
  private readonly stopped: Promise<void>;
  private closed = false;
  private lastStatus = "";

  private constructor(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    tempDir: string | undefined,
    stopped: Promise<void>,
  ) {
    this.child = child;
    this.tempDir = tempDir;
    this.stopped = stopped;
  }

  private async cleanupTempDir() {
    const dir = this.tempDir;
    if (!dir) return;
    this.tempDir = undefined;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    }).catch(() => {});
  }

  static async start(options: TrayOptions): Promise<DesktopTray> {
    const prepared = await prepareTrayCommand();
    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = (await spawnHelperWithRetry(prepared.executable, prepared.args, [
        "pipe",
        "pipe",
        "pipe",
      ])) as ChildProcessByStdio<Writable, Readable, Readable>;
    } catch (error) {
      if (prepared.tempDir) {
        await rm(prepared.tempDir, { recursive: true, force: true }).catch(
          () => {},
        );
      }
      throw error;
    }

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });

    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let readySettled = false;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        if (readySettled) return;
        readySettled = true;
        resolve();
      };
      rejectReady = (err) => {
        if (readySettled) return;
        readySettled = true;
        reject(err);
      };
    });

    const stopped = new Promise<void>((resolve) => {
      child.once("close", (code) => {
        rejectReady(
          new Error(
            `托盘进程已退出 (${code ?? "unknown"})${stderr ? `: ${stderr.trim()}` : ""}`,
          ),
        );
        resolve();
      });
    });

    child.on("error", (error) => {
      rejectReady(error);
      options.onError?.(error);
    });
    child.stdin.on("error", () => {});

    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      let msg: { type?: string; action?: string; message?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === "ready") {
        resolveReady();
      } else if (msg.type === "error") {
        const err = new Error(msg.message || "托盘初始化失败");
        rejectReady(err);
        options.onError?.(err);
      } else if (msg.type === "action") {
        if (msg.action === "open") options.onOpen();
        else if (msg.action === "open-data") options.onOpenData();
        else if (msg.action === "open-logs") options.onOpenLogs();
        else if (msg.action === "exit") options.onExit();
      }
    });

    const tray = new DesktopTray(child, prepared.tempDir, stopped);
    const timeout = setTimeout(() => {
      rejectReady(new Error("托盘启动超时"));
    }, 15000);
    timeout.unref();

    try {
      await ready;
      if (prepared.cleanupOnReady) {
        await tray.cleanupTempDir();
      }
      return tray;
    } catch (error) {
      await tray.close().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  setStatus(status: string) {
    if (this.closed) return;
    const clean = status.replace(/\s+/g, " ").trim() || "就绪";
    if (clean === this.lastStatus) return;
    this.lastStatus = clean;
    const label = `Course Pilot · ${clean}`;
    try {
      if (!this.child.stdin.destroyed) {
        this.child.stdin.write(
          `${JSON.stringify({ type: "status", text: label, tooltip: label })}\n`,
        );
      }
    } catch {}
  }

  openDirectory(path: string) {
    const target = resolve(path);
    try {
      mkdirSync(target, { recursive: true });
    } catch {}
    if (
      process.platform === "win32" &&
      !this.closed &&
      !this.child.stdin.destroyed
    ) {
      try {
        this.child.stdin.write(
          `${JSON.stringify({ type: "open-dir", path: target })}\n`,
        );
        return;
      } catch {}
    }
    openDirectory(target);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.child.stdin.destroyed) {
        this.child.stdin.end(`${JSON.stringify({ type: "quit" })}\n`);
      }
    } catch {}

    const killTimer = setTimeout(() => {
      try {
        this.child.kill();
      } catch {}
    }, 3000);
    killTimer.unref();

    try {
      await this.stopped;
    } finally {
      clearTimeout(killTimer);
      await this.cleanupTempDir();
    }
  }
}

export async function showNativeError(
  title: string,
  message: string,
): Promise<void> {
  if (process.platform === "win32") {
    try {
      await execFileAsync(
        powershellPath(),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-STA",
          "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show($env:CP_ERR_MSG, $env:CP_ERR_TITLE, 'OK', 'Error') | Out-Null",
        ],
        {
          windowsHide: true,
          env: { ...process.env, CP_ERR_TITLE: title, CP_ERR_MSG: message },
        },
      );
    } catch {}
    return;
  }

  if (process.platform === "darwin") {
    const bundled = resolveMacosBundledTray();
    if (bundled) {
      try {
        const child = await spawnHelperWithRetry(
          bundled,
          ["--alert"],
          ["pipe", "ignore", "ignore"],
        );
        await new Promise<void>((resolve) => {
          child.once("error", () => resolve());
          child.once("close", () => resolve());
          child.stdin?.on("error", () => {});
          child.stdin?.end(JSON.stringify({ title, message }));
        });
        return;
      } catch {}
    }
    try {
      await execFileAsync("osascript", [
        "-e",
        "on run argv\ndisplay alert (item 1 of argv) message (item 2 of argv) as critical\nend run",
        title,
        message,
      ]);
    } catch {}
  }
}

export function openDirectory(path: string) {
  const target = resolve(path);
  try {
    mkdirSync(target, { recursive: true });
  } catch {}
  const cmd =
    process.platform === "win32"
      ? join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")
      : process.platform === "darwin"
        ? "open"
        : "xdg-open";
  try {
    const child = spawn(cmd, [target], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
