import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceAppAsarFromStaging } from "../packages/desktop/scripts/app-asar-repack.mjs";
import {
  removeSourceMapFilesInDirectory,
  stripSourceMappingUrlCommentsInDirectory,
} from "../packages/desktop/scripts/packaged-sourcemap-cleanup.mjs";
import { resolvePlatformKeyForPackagedApp } from "../packages/desktop/scripts/target-platform.mjs";

const root = resolve(import.meta.dirname, "..");
const desktop = join(root, "packages/desktop");
const requireDesktop = createRequire(join(desktop, "package.json"));
const name = "ZCode Personal";
const id = "dev.zcode.personal";
const infoPath = (app) => join(app, "Contents/Info.plist");
const readInfo = (app) =>
  JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", infoPath(app)]));

export const personalEnv = {
  ZCODE_ENV: "production",
  ZCODE_PREVIEW_IDENTITY: "1",
  ZCODE_PERSONAL_MAC: "1",
  ZCODE_AUTO_UPDATE: "0",
  ZCODE_E2E_KEEP_BUILD_CACHE: "0",
};

export function checkShell(info, version, firstInstall = false) {
  const expected = firstInstall ? "dev.zcode.app" : id;
  if (info.CFBundleIdentifier !== expected || info.CFBundleShortVersionString !== version) {
    throw new Error(`Expected ${expected} version ${version} for this checkout`);
  }
}

export function personalInfo(info, header) {
  // Electron uses CFBundleName and CFBundleExecutable to locate the original helpers.
  const copy = { ...info, CFBundleDisplayName: name, CFBundleIdentifier: id };
  delete copy.CFBundleURLTypes;
  delete copy.CFBundleDocumentTypes;
  copy.ElectronAsarIntegrity = {
    "Resources/app.asar": {
      algorithm: "SHA256",
      hash: createHash("sha256").update(header).digest("hex"),
    },
  };
  return copy;
}

async function repackage(app, temp, info) {
  const asar = requireDesktop("@electron/asar");
  const asarCLI = join(
    dirname(requireDesktop.resolve("@electron/asar/package.json")),
    "bin/asar.js",
  );
  const appAsarPath = join(app, "Contents/Resources/app.asar");
  const sourceDir = join(temp, "source");
  asar.extractAll(appAsarPath, sourceDir);
  const manifest = join(sourceDir, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.version !== info.CFBundleShortVersionString) throw new Error("Runtime version mismatch");
  writeFileSync(manifest, JSON.stringify({ ...pkg, productName: name }));
  const out = join(sourceDir, "out");
  rmSync(out, { recursive: true });
  // Type checking can leave extra declarations and build caches in out/.
  mkdirSync(out);
  for (const part of [
    "extension-host",
    "host",
    "main",
    "metadata",
    "plugin-sandbox",
    "preinstalled-tools",
    "preload",
    "renderer",
    "scheduler",
  ]) {
    cpSync(join(desktop, "out", part), join(out, part), { recursive: true });
  }
  removeSourceMapFilesInDirectory(out);
  stripSourceMappingUrlCommentsInDirectory(out);
  // Personal build must stage the agent runtime from the repo tree, not the
  // shell's own Resources/glm copy — ditto carries the shell's old bundle
  // forward, which would keep the previous build's zcode.cjs and plugin
  // runtimes in place (they are not part of the asar). Staging from the repo
  // is what prepare:agent-bundle produced just before this build.
  const stagedGlm = join(desktop, "bundled-agents", resolvePlatformKeyForPackagedApp(), "glm");
  if (!existsSync(stagedGlm)) {
    throw new Error(`Missing staged agent bundle: ${stagedGlm} (run pnpm --filter @zcode/desktop prepare:agent-bundle first)`);
  }
  const glmDir = join(app, "Contents/Resources/glm");
  rmSync(glmDir, { recursive: true });
  cpSync(stagedGlm, glmDir, { recursive: true });
  await replaceAppAsarFromStaging({
    sourceDir,
    appAsarPath,
    targetPlatformKey: resolvePlatformKeyForPackagedApp(),
    runAsarCommand: (args) =>
      execFileSync(process.execPath, [asarCLI, ...args], { stdio: "inherit" }),
  });
  asar.uncache(appAsarPath);
  const { headerString } = asar.getRawHeader(appAsarPath);
  for (const entry of [
    "main/index.js",
    "host/index.js",
    "preload/index.cjs",
    "renderer/index.html",
  ]) {
    const path = "out/" + entry;
    if (!asar.extractFile(appAsarPath, path).equals(readFileSync(join(sourceDir, path)))) {
      throw new Error(`Packaged file differs from build: ${path}`);
    }
  }
  execFileSync("plutil", ["-convert", "xml1", "-o", infoPath(app), "-"], {
    input: JSON.stringify(personalInfo(info, headerString)),
  });
  execFileSync("codesign", [
    "--force",
    "--sign",
    "-",
    "--options",
    "runtime",
    "--entitlements",
    join(desktop, "build/entitlements.mac.plist"),
    app,
  ]);
  execFileSync("codesign", ["--verify", "--deep", "--strict", app]);
}

export function isRunning(commands, target) {
  return commands
    .split("\n")
    .some((line) => line === name || line.startsWith(target + "/Contents/"));
}

function checkTarget(target) {
  if (!existsSync(target)) return;
  if (lstatSync(target).isSymbolicLink() || readInfo(target).CFBundleIdentifier !== id) {
    throw new Error(`Refusing to replace an unrelated application at ${target}`);
  }
  const running = execFileSync("ps", ["-axo", "comm="], { encoding: "utf8" });
  if (isRunning(running, target)) throw new Error(`Quit ${name} before rebuilding`);
}

async function build() {
  if (process.platform !== "darwin") throw new Error("macOS required");
  const apps = join(homedir(), "Applications");
  const target = join(apps, name + ".app");
  checkTarget(target);
  const firstInstall = !existsSync(target);
  const shell = firstInstall ? process.env.ZCODE_MAC_RUNTIME : target;
  if (!shell) throw new Error("Set ZCODE_MAC_RUNTIME to a signed ZCode app for the first install");
  const info = readInfo(shell);
  checkShell(
    info,
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
    firstInstall,
  );
  execFileSync("codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R",
    firstInstall
      ? '=anchor apple generic and certificate leaf[subject.OU] = "8A5X4JJ39T"'
      : `=identifier "${id}"`,
    shell,
  ]);
  execFileSync("pnpm", ["--filter", "@zcode/desktop", "build:no-runtime-assets"], {
    cwd: root,
    env: { ...process.env, ...personalEnv },
    stdio: "inherit",
  });
  mkdirSync(apps, { recursive: true });
  const temp = mkdtempSync(join(apps, "ZCode-build-"));
  const app = join(temp, name + ".app");
  const previous = join(temp, "previous.app");
  let installed = false;
  try {
    execFileSync("ditto", [shell, app]);
    await repackage(app, temp, info);
    checkTarget(target);
    if (existsSync(target)) renameSync(target, previous);
    try {
      renameSync(app, target);
      installed = true;
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, target);
      throw error;
    }
    console.log(`Installed ${target}`);
  } finally {
    if (installed || !existsSync(previous)) rmSync(temp, { recursive: true, force: true });
    else console.error(`Previous bundle retained at ${previous}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await build();
