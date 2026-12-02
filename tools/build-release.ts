import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild, { type Plugin } from "esbuild";
import { inject } from "postject";
import * as ResEdit from "resedit";

const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs() {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const idx = process.argv.indexOf("--version");
  const raw =
    idx >= 0 && process.argv[idx + 1]
      ? process.argv[idx + 1]
      : String(pkg.version || "0.0.0");
  const version = raw.replace(/^v/i, "").trim();
  if (!version || !/^[0-9A-Za-z._-]+$/.test(version)) {
    throw new Error(`Invalid release version: ${raw}`);
  }
  return { version };
}

function numericVersionParts(
  version: string,
): [number, number, number, number] {
  const m = version.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return [0, 0, 0, 0];
  const clamp = (v?: string) => Math.min(65535, Number(v || 0));
  return [clamp(m[1]), clamp(m[2]), clamp(m[3]), clamp(m[4])];
}

function run(cmd: string, args: string[], cwd = ROOT) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function findCsc(): string {
  const csc = join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (!existsSync(csc)) throw new Error(`csc.exe not found at ${csc}`);
  return csc;
}

function createStealthCdpSeaPlugin(stealthcdpVersion: string): Plugin {
  return {
    name: "stealthcdp-sea",
    setup(build) {
      build.onLoad(
        { filter: /[\\/]stealthcdp[\\/]dist[\\/]version\.js$/ },
        () => ({
          contents: `export const PACKAGE = ${JSON.stringify({
            name: "stealthcdp",
            version: stealthcdpVersion,
          })};\n`,
          loader: "js",
        }),
      );

      // On Windows, passing `windowsHide: true` to spawn() sets STARTUPINFO
      // wShowWindow = SW_HIDE, which causes headful Microsoft Edge to launch
      // with an invisible Win32 window when spawned directly (without guardian).
      build.onLoad(
        { filter: /[\\/]stealthcdp[\\/]dist[\\/]browser[\\/]launcher\.js$/ },
        (args) => {
          const source = readFileSync(args.path, "utf8");
          const target = "windowsHide: true,";
          if (!source.includes(target)) {
            throw new Error(
              "stealthcdp launcher.js structure changed; please check windowsHide patch in tools/build-release.ts",
            );
          }
          return {
            contents: source.replace(
              target,
              "windowsHide: options.headless === true,",
            ),
            loader: "js",
          };
        },
      );
    },
  };
}

function stripPeAuthenticode(sourceExe: string, destExe: string) {
  const buf = Buffer.from(readFileSync(sourceExe));
  const peOff = buf.readUInt32LE(0x3c);
  const magic = buf.readUInt16LE(peOff + 24);
  const isPe64 = magic === 0x20b;
  const checksumOff = peOff + 24 + 64;
  const secDirOff = peOff + 24 + (isPe64 ? 112 : 96) + 4 * 8;
  const certOffset = buf.readUInt32LE(secDirOff);
  const certSize = buf.readUInt32LE(secDirOff + 4);
  buf.writeUInt32LE(0, checksumOff);
  buf.writeUInt32LE(0, secDirOff);
  buf.writeUInt32LE(0, secDirOff + 4);
  const trimmed =
    certOffset > 0 && certSize > 0 && certOffset + certSize === buf.length
      ? buf.subarray(0, certOffset)
      : buf;
  writeFileSync(destExe, trimmed);
}

function patchWindowsExecutable(
  exePath: string,
  icoPath: string,
  version: string,
) {
  const exeBuf = readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(exeBuf, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(readFileSync(icoPath));
  const existingGroups = ResEdit.Resource.IconGroupEntry.fromEntries(
    res.entries,
  );
  const iconId = existingGroups[0]?.id ?? 1;
  const iconLang = existingGroups[0]?.lang ?? 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    iconId,
    iconLang,
    iconFile.icons.map((item) => item.data),
  );

  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList[0] ?? ResEdit.Resource.VersionInfo.createEmpty();
  const [maj, min, patch, build] = numericVersionParts(version);
  vi.setFileVersion(maj, min, patch, build, 1033);
  vi.setProductVersion(maj, min, patch, build, 1033);
  vi.setStringValues(
    { lang: 1033, codepage: 1200 },
    {
      CompanyName: "Course Pilot",
      FileDescription: "Course Pilot - 网上大学自动化挂课工作台",
      FileVersion: version,
      InternalName: "course-pilot",
      OriginalFilename: "course-pilot.exe",
      ProductName: "Course Pilot",
      ProductVersion: version,
    },
  );
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);

  // Switch PE subsystem from CUI (3) to Windows GUI (2) so double-clicking opens
  // directly into the system tray and browser workbench without a console window.
  exe.newHeader.optionalHeader.subsystem = 2;

  writeFileSync(exePath, Buffer.from(exe.generate()));
}

function verifyWindowsGuiSubsystem(exePath: string) {
  const buf = readFileSync(exePath);
  const peOff = buf.readUInt32LE(0x3c);
  const subsystem = buf.readUInt16LE(peOff + 24 + 68);
  if (subsystem !== 2) {
    throw new Error(
      `Expected Windows GUI subsystem (2), got ${subsystem} in ${exePath}`,
    );
  }
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function infoPlist(version: string): string {
  const safeVersion = xmlEscape(version);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Course Pilot</string>
  <key>CFBundleExecutable</key>
  <string>course-pilot</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>io.github.jaykwok.course-pilot</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Course Pilot</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${safeVersion}</string>
  <key>CFBundleVersion</key>
  <string>${safeVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

async function main() {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error(
      `Release packaging currently supports Windows and macOS (got ${process.platform})`,
    );
  }

  const { version } = parseArgs();
  const stealthcdpPkg = JSON.parse(
    readFileSync(
      join(ROOT, "node_modules", "stealthcdp", "package.json"),
      "utf8",
    ),
  );
  const stealthcdpVersion = String(stealthcdpPkg.version || "unknown");

  const clientJs = join(ROOT, "dist", "src", "web", "client.js");
  if (!existsSync(clientJs)) {
    throw new Error(
      "dist/src/web/client.js not found. Run `npm run build` first.",
    );
  }

  const releaseDir = join(ROOT, "build", "release");
  const tmpDir = join(releaseDir, "tmp");
  rmSync(releaseDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });

  const versionsPath = join(tmpDir, "versions.json");
  writeFileSync(
    versionsPath,
    JSON.stringify({ app: version, stealthcdp: stealthcdpVersion }),
    "utf8",
  );

  const seaAssets: Record<string, string> = {
    "web/client.js": clientJs,
    "web/index.html": join(ROOT, "src", "web", "static", "index.html"),
    "web/style.css": join(ROOT, "src", "web", "static", "style.css"),
    "web/logo.svg": join(ROOT, "src", "web", "static", "logo.svg"),
    "web/favicon.svg": join(ROOT, "src", "web", "static", "favicon.svg"),
    "web/favicon-dark.svg": join(
      ROOT,
      "src",
      "web",
      "static",
      "favicon-dark.svg",
    ),
    "meta/versions.json": versionsPath,
  };

  let icoPath = "";
  let icnsPath = "";
  let macosTrayBin = "";

  if (process.platform === "win32") {
    const csc = findCsc();
    const iconToolExe = join(tmpDir, "render-win-icons.exe");
    icoPath = join(tmpDir, "app.ico");

    console.log("Compiling build-time Windows icon renderer...");
    run(csc, [
      "/nologo",
      "/utf8output",
      "/optimize+",
      "/target:exe",
      "/reference:System.Drawing.dll",
      `/out:${iconToolExe}`,
      join(ROOT, "tools", "render-win-icons.cs"),
    ]);

    console.log("Rendering Windows application and tray icons...");
    run(iconToolExe, ["--output-dir", tmpDir]);

    seaAssets["desktop/tray-win.ps1"] = join(
      ROOT,
      "src",
      "desktop",
      "tray-win.ps1",
    );
    seaAssets["desktop/tray-light.ico"] = join(tmpDir, "tray-light.ico");
    seaAssets["desktop/tray-dark.ico"] = join(tmpDir, "tray-dark.ico");
  } else {
    macosTrayBin = join(tmpDir, "tray-macos");
    const iconsetDir = join(tmpDir, "AppIcon.iconset");
    icnsPath = join(tmpDir, "AppIcon.icns");

    console.log("Compiling macOS menu bar tray helper...");
    run("swiftc", [
      "-O",
      "-framework",
      "AppKit",
      join(ROOT, "src", "desktop", "tray-macos.swift"),
      "-o",
      macosTrayBin,
    ]);
    chmodSync(macosTrayBin, 0o755);

    console.log("Rendering macOS application iconset...");
    run(macosTrayBin, ["--render-iconset", iconsetDir]);
    run("iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath]);
  }

  console.log("Bundling server entrypoint with esbuild...");
  const bundlePath = join(tmpDir, "bundle.cjs");
  await esbuild.build({
    entryPoints: [join(ROOT, "src", "main.ts")],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["bufferutil", "utf-8-validate"],
    plugins: [createStealthCdpSeaPlugin(stealthcdpVersion)],
    logOverride: { "empty-import-meta": "silent" },
    logLevel: "warning",
  });

  console.log("Generating Node.js SEA blob...");
  const seaBlobPath = join(tmpDir, "sea-prep.blob");
  const seaConfigPath = join(tmpDir, "sea-config.json");
  writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: seaBlobPath,
        disableExperimentalSEAWarning: true,
        useCodeCache: true,
        assets: seaAssets,
      },
      null,
      2,
    ),
    "utf8",
  );
  run(process.execPath, ["--experimental-sea-config", seaConfigPath]);

  const seaBlob = readFileSync(seaBlobPath);

  if (process.platform === "win32") {
    const exePath = join(releaseDir, "course-pilot.exe");
    console.log("Preparing unsigned Node binary copy...");
    stripPeAuthenticode(process.execPath, exePath);

    console.log("Injecting SEA blob with postject...");
    await inject(exePath, "NODE_SEA_BLOB", seaBlob, {
      sentinelFuse: SEA_FUSE,
    });

    console.log("Patching Windows icon, version info, and GUI subsystem...");
    patchWindowsExecutable(exePath, icoPath, version);
    verifyWindowsGuiSubsystem(exePath);

    const archiveName = `course-pilot-${version}-windows-${process.arch}.zip`;
    const archivePath = join(releaseDir, archiveName);
    console.log(`Packaging ${archiveName}...`);
    const tar = join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "tar.exe",
    );
    run(tar, [
      "-a",
      "-c",
      "-f",
      archivePath,
      "-C",
      releaseDir,
      "course-pilot.exe",
    ]);
    console.log(`Release artifact ready: ${archivePath}`);
  } else {
    const appDir = join(releaseDir, "Course Pilot.app");
    const contentsDir = join(appDir, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const helpersDir = join(contentsDir, "Helpers");
    const resourcesDir = join(contentsDir, "Resources");
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(helpersDir, { recursive: true });
    mkdirSync(resourcesDir, { recursive: true });

    const binPath = join(macosDir, "course-pilot");
    copyFileSync(process.execPath, binPath);
    chmodSync(binPath, 0o755);

    console.log("Removing original Node signature...");
    run("codesign", ["--remove-signature", binPath]);

    console.log("Injecting SEA blob with postject...");
    await inject(binPath, "NODE_SEA_BLOB", seaBlob, {
      sentinelFuse: SEA_FUSE,
      machoSegmentName: "NODE_SEA",
    });

    writeFileSync(join(contentsDir, "Info.plist"), infoPlist(version), "utf8");
    copyFileSync(icnsPath, join(resourcesDir, "AppIcon.icns"));
    const helperPath = join(helpersDir, "tray-macos");
    copyFileSync(macosTrayBin, helperPath);
    chmodSync(helperPath, 0o755);
    chmodSync(binPath, 0o755);

    console.log("Ad-hoc signing Course Pilot.app...");
    run("codesign", ["--force", "--sign", "-", helperPath]);
    run("codesign", ["--force", "--deep", "--sign", "-", appDir]);
    run("codesign", ["--verify", "--deep", "--strict", appDir]);

    const archiveName = `course-pilot-${version}-macos-${process.arch}.zip`;
    const archivePath = join(releaseDir, archiveName);
    console.log(`Packaging ${archiveName}...`);
    run("ditto", [
      "-c",
      "-k",
      "--sequesterRsrc",
      "--keepParent",
      appDir,
      archivePath,
    ]);
    console.log(`Release artifact ready: ${archivePath}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
