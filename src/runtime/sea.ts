import { closeSync, openSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import sea from "node:sea";
import { fileURLToPath } from "node:url";

export interface EmbeddedVersions {
  app: string;
  stealthcdp: string;
}

export interface PortableRootOptions {
  execPath?: string;
  platform?: NodeJS.Platform;
  home?: string;
  localAppData?: string;
  writable?: (dir: string) => boolean;
}

let cachedVersions: EmbeddedVersions | null | undefined;

export function isSea(): boolean {
  try {
    return sea.isSea();
  } catch {
    return false;
  }
}

export function getSeaRawAsset(key: string): Buffer | null {
  if (!isSea()) return null;
  try {
    return Buffer.from(sea.getRawAsset(key));
  } catch {
    return null;
  }
}

function getSeaTextAsset(key: string): string | null {
  if (!isSea()) return null;
  try {
    return sea.getAsset(key, "utf8");
  } catch {
    return null;
  }
}

export function embeddedVersions(): EmbeddedVersions | null {
  if (cachedVersions !== undefined) return cachedVersions;
  const text = getSeaTextAsset("meta/versions.json");
  if (!text) {
    cachedVersions = null;
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Partial<EmbeddedVersions>;
    cachedVersions = {
      app:
        typeof parsed.app === "string" && parsed.app ? parsed.app : "unknown",
      stealthcdp:
        typeof parsed.stealthcdp === "string" && parsed.stealthcdp
          ? parsed.stealthcdp
          : "unknown",
    };
  } catch {
    cachedVersions = null;
  }
  return cachedVersions;
}

function isDirectoryWritable(dir: string): boolean {
  const probe = join(
    dir,
    `.course-pilot-write-probe-${process.pid}-${Date.now()}`,
  );
  try {
    const fd = openSync(probe, "wx", 0o600);
    closeSync(fd);
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

export function resolvePortableRoot(options: PortableRootOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : posix;
  const execPath = options.execPath ?? process.execPath;
  const home = options.home ?? homedir();
  const writable = options.writable ?? isDirectoryWritable;
  const execDir = pathApi.dirname(execPath);

  if (platform === "darwin") {
    const fallback = pathApi.join(
      home,
      "Library",
      "Application Support",
      "Course Pilot",
    );
    const contentsDir = pathApi.dirname(execDir);
    const appDir = pathApi.dirname(contentsDir);
    const insideBundle =
      pathApi.basename(execDir) === "MacOS" &&
      pathApi.basename(contentsDir) === "Contents" &&
      appDir.endsWith(".app");
    const candidate = insideBundle ? pathApi.dirname(appDir) : execDir;
    const normalized = pathApi.normalize(candidate);
    const userApps = pathApi.normalize(pathApi.join(home, "Applications"));
    const blocked =
      normalized === "/Applications" ||
      normalized.startsWith("/Applications/") ||
      normalized === userApps ||
      normalized.startsWith(`${userApps}/`) ||
      normalized.includes("/AppTranslocation/") ||
      normalized.startsWith("/Volumes/");
    if (!blocked && writable(normalized)) return normalized;
    return fallback;
  }

  if (platform === "win32") {
    const fallback = pathApi.join(
      options.localAppData ?? process.env.LOCALAPPDATA ?? home,
      "Course Pilot",
    );
    return writable(execDir) ? execDir : fallback;
  }

  const fallback = pathApi.join(home, ".course-pilot");
  return writable(execDir) ? execDir : fallback;
}

export function resolveRuntimeRoot(moduleUrl?: string): string {
  const override = process.env.COURSE_PILOT_HOME?.trim();
  if (override) return resolve(override);
  if (isSea()) return resolvePortableRoot();
  if (moduleUrl) {
    return resolve(
      dirname(fileURLToPath(moduleUrl)),
      moduleUrl.includes("/dist/") ? "../.." : "..",
    );
  }
  return process.cwd();
}

export async function readWebAsset(
  root: string,
  name: string,
): Promise<Buffer> {
  if (isSea()) {
    const key = name === "app.js" ? "web/client.js" : `web/${name}`;
    const raw = getSeaRawAsset(key);
    if (!raw) throw new Error(`缺少内置页面资源：${name}`);
    return raw;
  }
  const file =
    name === "app.js"
      ? join(root, "dist/src/web/client.js")
      : join(root, "dist/src/web/static", name);
  return readFile(file);
}
