import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { acquireInstance } from "../src/application/instance.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function releaseExecutable(): string {
  const path =
    process.platform === "win32"
      ? join(ROOT, "build", "release", "course-pilot.exe")
      : join(
          ROOT,
          "build",
          "release",
          "Course Pilot.app",
          "Contents",
          "MacOS",
          "course-pilot",
        );
  if (!existsSync(path)) {
    throw new Error(`Built executable not found: ${path}`);
  }
  return path;
}

function listHelperTempDirs(): Set<string> {
  try {
    return new Set(
      readdirSync(tmpdir()).filter(
        (name) =>
          name.startsWith("course-pilot-tray-") ||
          name.startsWith("stealthcdp-guardian-"),
      ),
    );
  } catch {
    return new Set();
  }
}

async function waitForInstance(
  dataDir: string,
  timeoutMs: number,
  exited: () => boolean,
): Promise<{ origin: string; key: string }> {
  const instanceFile = join(dataDir, "instance.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited()) {
      throw new Error("Compiled executable exited before publishing instance");
    }
    if (existsSync(instanceFile)) {
      try {
        const data = JSON.parse(readFileSync(instanceFile, "utf8"));
        if (typeof data.origin === "string" && typeof data.key === "string") {
          return { origin: data.origin, key: data.key };
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timed out waiting for compiled executable to start");
}

async function assertWindowsBrowserVisible(parentPid: number) {
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script = `
Add-Type 'using System; using System.Text; using System.Runtime.InteropServices;
public class SmokeWinCheck {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
}'
$pids = @(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${parentPid} -and ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') } | Select-Object -ExpandProperty ProcessId)
$visible = 0
$hidden = 0
[SmokeWinCheck]::EnumWindows({
  param($h, $l)
  [uint32]$wp = 0
  [void][SmokeWinCheck]::GetWindowThreadProcessId($h, [ref]$wp)
  if ($pids -contains $wp) {
    $cl = New-Object System.Text.StringBuilder 128
    [void][SmokeWinCheck]::GetClassName($h, $cl, 128)
    if ($cl.ToString() -eq 'Chrome_WidgetWin_1') {
      if ([SmokeWinCheck]::IsWindowVisible($h)) { $script:visible++ } else { $script:hidden++ }
    }
  }
  return $true
}, [IntPtr]::Zero) | Out-Null
Write-Output "$visible,$hidden"
`;
  const deadline = Date.now() + 5000;
  let last = "0,0";
  while (Date.now() < deadline) {
    const res = await execFileAsync(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 10000, windowsHide: true },
    );
    last = res.stdout.trim();
    const [visible] = last.split(",").map(Number);
    if (visible > 0) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `Browser main window is not visible on Windows (visible,hidden=${last})`,
  );
}

async function main() {
  const binary = releaseExecutable();
  const tempRoot = await mkdtemp(join(ROOT, "build", "smoke-release-"));
  const dataDir = join(tempRoot, "data");
  const env = {
    ...process.env,
    COURSE_PILOT_HOME: tempRoot,
    COURSE_AFK_QUIET: "1",
    ...(process.platform === "win32"
      ? { __COMPAT_LAYER: "DetectorsAppHealth" }
      : {}),
  };

  try {
    console.log(`1/2 Checking --check-startup on ${binary}...`);
    const startup = await execFileAsync(binary, ["--check-startup"], {
      env,
      timeout: 20000,
      windowsHide: true,
    });
    assert.match(startup.stdout, /Node\.js 和浏览器已就绪/);

    if (process.platform === "darwin") {
      const helper = join(
        ROOT,
        "build",
        "release",
        "Course Pilot.app",
        "Contents",
        "Helpers",
        "tray-macos",
      );
      assert.equal(
        existsSync(helper),
        true,
        `Bundled macOS tray helper missing: ${helper}`,
      );
    }

    console.log(
      "2/2 Verifying live SEA startup, embedded assets, tray, pipe transport, and reopen...",
    );
    const tempDirsBefore = listHelperTempDirs();
    const child = spawn(binary, [], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    let childExited = false;
    const closed = new Promise<number | null>((resolveExit) => {
      child.once("close", (code) => {
        childExited = true;
        resolveExit(code);
      });
    });

    try {
      const instance = await waitForInstance(dataDir, 45000, () => childExited);

      const newTempDirs = [...listHelperTempDirs()].filter(
        (name) => !tempDirsBefore.has(name),
      );
      assert.deepEqual(
        newTempDirs,
        [],
        `Unexpected temp helper directories left behind: ${newTempDirs.join(", ")}`,
      );

      if (process.platform === "win32" && child.pid) {
        await assertWindowsBrowserVisible(child.pid);
      }

      const indexRes = await fetch(`${instance.origin}/`);
      assert.equal(indexRes.status, 200);
      const html = await indexRes.text();
      assert.match(html, /<html/i);

      const appJsRes = await fetch(`${instance.origin}/app.js`);
      assert.equal(appJsRes.status, 200);
      assert.ok((await appJsRes.text()).length > 1000);

      const cssRes = await fetch(`${instance.origin}/style.css`);
      assert.equal(cssRes.status, 200);
      assert.ok((await cssRes.text()).length > 500);

      const reopenRes = await fetch(`${instance.origin}/api/reopen`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: instance.key }),
      });
      assert.equal(reopenRes.status, 200);
      assert.deepEqual(await reopenRes.json(), { ok: true });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}${stderr ? `\nstderr:\n${stderr}` : ""}`,
      );
    } finally {
      if (!childExited) {
        child.kill("SIGTERM");
        await Promise.race([closed, new Promise((r) => setTimeout(r, 10000))]);
        if (!childExited) {
          child.kill("SIGKILL");
          await closed;
        }
      }
    }

    // Verify instance lock and browser process released cleanly after exit.
    let owned = false;
    for (let i = 0; i < 20; i++) {
      try {
        const probe = await acquireInstance(dataDir);
        if (probe.owned) {
          await probe.close();
          owned = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(owned, true, "Instance lock was not released after shutdown");

    const errorLog = join(tempRoot, "logs", "app-error.log");
    if (existsSync(errorLog)) {
      const content = readFileSync(errorLog, "utf8").trim();
      assert.equal(
        content,
        "",
        `Unexpected errors in app-error.log:\n${content}`,
      );
    }

    console.log("Release binary smoke test passed!");
  } finally {
    await rm(tempRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 250,
    }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
