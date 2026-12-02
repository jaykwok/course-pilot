import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeBrowserEnvironment } from "../src/browser/runtime.ts";
import { resolveMacosBundledTray } from "../src/desktop/tray.ts";
import { resolvePortableRoot } from "../src/runtime/sea.ts";
import { WebServer } from "../src/web/server.ts";
import { application } from "./helpers.ts";

test("sanitizeBrowserEnvironment removes Windows __COMPAT_LAYER regardless of casing", () => {
  const env: Record<string, string | undefined> = {
    PATH: "C:\\Windows",
    __COMPAT_LAYER: "DetectorsAppHealth",
    __compat_layer: "RunAsInvoker",
  };
  sanitizeBrowserEnvironment(env);
  if (process.platform === "win32") {
    assert.equal(env.__COMPAT_LAYER, undefined);
    assert.equal(env.__compat_layer, undefined);
    assert.equal(env.PATH, "C:\\Windows");
  } else {
    assert.equal(env.__COMPAT_LAYER, "DetectorsAppHealth");
  }
});

test("resolvePortableRoot picks executable directory on Windows when writable and LOCALAPPDATA otherwise", () => {
  assert.equal(
    resolvePortableRoot({
      platform: "win32",
      execPath: "D:\\Tools\\course-pilot\\course-pilot.exe",
      home: "C:\\Users\\Alice",
      localAppData: "C:\\Users\\Alice\\AppData\\Local",
      writable: () => true,
    }),
    "D:\\Tools\\course-pilot",
  );

  assert.equal(
    resolvePortableRoot({
      platform: "win32",
      execPath: "C:\\Program Files\\Course Pilot\\course-pilot.exe",
      home: "C:\\Users\\Alice",
      localAppData: "C:\\Users\\Alice\\AppData\\Local",
      writable: () => false,
    }),
    "C:\\Users\\Alice\\AppData\\Local\\Course Pilot",
  );
});

test("resolvePortableRoot resolves portable sibling directory or Application Support on macOS", () => {
  const home = "/Users/alice";
  const appSupport = "/Users/alice/Library/Application Support/Course Pilot";

  assert.equal(
    resolvePortableRoot({
      platform: "darwin",
      execPath:
        "/Users/alice/CoursePilot/Course Pilot.app/Contents/MacOS/course-pilot",
      home,
      writable: () => true,
    }),
    "/Users/alice/CoursePilot",
  );

  for (const blockedPath of [
    "/Applications/Course Pilot.app/Contents/MacOS/course-pilot",
    "/Users/alice/Applications/Course Pilot.app/Contents/MacOS/course-pilot",
    "/private/var/folders/xx/yy/T/AppTranslocation/1234/d/Course Pilot.app/Contents/MacOS/course-pilot",
    "/Volumes/Course Pilot/Course Pilot.app/Contents/MacOS/course-pilot",
  ]) {
    assert.equal(
      resolvePortableRoot({
        platform: "darwin",
        execPath: blockedPath,
        home,
        writable: () => true,
      }),
      appSupport,
      `expected fallback for ${blockedPath}`,
    );
  }

  assert.equal(
    resolvePortableRoot({
      platform: "darwin",
      execPath: "/Users/alice/bin/course-pilot",
      home,
      writable: () => true,
    }),
    "/Users/alice/bin",
  );

  assert.equal(
    resolvePortableRoot({
      platform: "darwin",
      execPath: "/usr/local/bin/course-pilot",
      home,
      writable: () => false,
    }),
    appSupport,
  );
});

test("resolveMacosBundledTray resolves Contents/Helpers/tray-macos inside .app bundle", () => {
  const execPath =
    "/Users/alice/CoursePilot/Course Pilot.app/Contents/MacOS/course-pilot";
  const expected =
    "/Users/alice/CoursePilot/Course Pilot.app/Contents/Helpers/tray-macos";

  assert.equal(
    resolveMacosBundledTray(execPath, (p) => p === expected),
    expected,
  );
  assert.equal(
    resolveMacosBundledTray(execPath, () => false),
    undefined,
  );
  assert.equal(
    resolveMacosBundledTray("/Users/alice/bin/course-pilot", () => true),
    undefined,
  );
});

test("WebServer.reissueBootstrap issues a fresh one-time session bootstrap token", async () => {
  const f = await application();
  const server = new WebServer(f.app);
  try {
    const initialUrl = await server.start(0);
    const firstToken = new URL(initialUrl).hash.slice("#bootstrap=".length);
    const first = await fetch(`${server.origin}/api/session`, {
      method: "POST",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ bootstrap: firstToken }),
    });
    assert.equal(first.status, 200);

    const replay = await fetch(`${server.origin}/api/session`, {
      method: "POST",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ bootstrap: firstToken }),
    });
    assert.equal(replay.status, 401);

    const freshUrl = server.reissueBootstrap();
    const secondToken = new URL(freshUrl).hash.slice("#bootstrap=".length);
    assert.notEqual(secondToken, firstToken);

    const second = await fetch(`${server.origin}/api/session`, {
      method: "POST",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ bootstrap: secondToken }),
    });
    assert.equal(second.status, 200);

    const secondReplay = await fetch(`${server.origin}/api/session`, {
      method: "POST",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ bootstrap: secondToken }),
    });
    assert.equal(secondReplay.status, 401);
  } finally {
    await server.close();
    await f.close();
  }
});
