import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const releaseRoot = join(projectRoot, "release");
const artifactRoot = join(releaseRoot, "artifacts");
const pnpmWorkspaceConfig = join(projectRoot, "pnpm-workspace.yaml");
const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
const electronPackage = JSON.parse(await readFile(join(projectRoot, "node_modules", "electron", "package.json"), "utf8"));
const clientSource = JSON.parse(await readFile(join(projectRoot, "client-source.json"), "utf8"));
const builderConfig = await readFile(join(projectRoot, "electron-builder.yml"));
const lockfile = await readFile(join(projectRoot, "pnpm-lock.yaml"));

if (process.platform !== "linux") {
  throw new Error("Local packaging currently targets Linux only.");
}

if (!/^[0-9a-f]{40}$/i.test(clientSource.commit)) {
  throw new Error("client-source.json must contain a full pinned Client commit.");
}

const packageManagerVersion = packageJson.packageManager?.match(/^pnpm@(.+)$/)?.[1];
if (!packageManagerVersion) {
  throw new Error("package.json must pin pnpm in packageManager.");
}

const actualPnpmVersion = execFileSync("pnpm", ["--version"], {
  cwd: projectRoot,
  encoding: "utf8",
}).trim();
if (actualPnpmVersion !== packageManagerVersion) {
  throw new Error(`Expected pnpm ${packageManagerVersion}; found ${actualPnpmVersion}.`);
}

const sourceStatus = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
  cwd: projectRoot,
  encoding: "utf8",
}).trim().split("\n").filter((line) => line && line !== "?? pnpm-workspace.yaml");
if (sourceStatus.length > 0) {
  throw new Error("Run local packaging without source changes so metadata identifies the exact source commit.");
}
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: projectRoot,
  encoding: "utf8",
}).trim();
const sourceCommitTimestamp = execFileSync("git", ["show", "-s", "--format=%ct", sourceCommit], {
  cwd: projectRoot,
  encoding: "utf8",
}).trim();
const reproducibleTimestamp = /^\d+$/.test(sourceCommitTimestamp)
  ? sourceCommitTimestamp
  : "0";

function run(command, args, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: projectRoot, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} ${args.join(" ")} exited with status ${code}`));
    });
  });
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function repackAppImage(appImagePath, appDirectory) {
  const offsetText = execFileSync(appImagePath, ["--appimage-offset"], {
    cwd: projectRoot,
    encoding: "utf8",
  }).trim();
  if (!/^\d+$/.test(offsetText)) {
    throw new Error(`Could not determine AppImage runtime offset: ${appImagePath}`);
  }
  const offset = Number(offsetText);
  if (!Number.isSafeInteger(offset) || offset <= 0) {
    throw new Error(`Invalid AppImage runtime offset: ${offsetText}`);
  }

  const temporaryRoot = await mkdtemp(join(releaseRoot, ".appimage-repack-"));
  const squashfsPath = join(temporaryRoot, "filesystem.squashfs");
  const repackedPath = join(temporaryRoot, "repacked.AppImage");
  try {
    await run("mksquashfs", [
      appDirectory,
      squashfsPath,
      "-noappend",
      "-comp",
      "gzip",
      "-b",
      "131072",
      "-no-fragments",
      "-no-xattrs",
      "-all-root",
      "-repro-time",
      reproducibleTimestamp,
      "-no-progress",
    ], {
      ...process.env,
      LC_ALL: "C",
      TZ: "UTC",
    });

    async function* contents() {
      for await (const chunk of createReadStream(appImagePath, { start: 0, end: offset - 1 })) {
        yield chunk;
      }
      for await (const chunk of createReadStream(squashfsPath)) {
        yield chunk;
      }
    }

    await pipeline(
      Readable.from(contents()),
      createWriteStream(repackedPath, { mode: 0o755 }),
    );
    await chmod(repackedPath, 0o755);
    await rename(repackedPath, appImagePath);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

await rm(artifactRoot, { recursive: true, force: true });
await rm(join(releaseRoot, "build-metadata.json"), { force: true });
await mkdir(releaseRoot, { recursive: true });

if (await exists(pnpmWorkspaceConfig)) {
  await run("pnpm", ["install", "--frozen-lockfile"]);
} else {
  try {
    await run("pnpm", [
      "install",
      "--frozen-lockfile",
      "--allow-build",
      "electron",
      "--allow-build",
      "esbuild",
      "--allow-build",
      "electron-winstaller",
    ]);
  } finally {
    await rm(pnpmWorkspaceConfig, { force: true });
  }
}
await run("pnpm", ["build:client"]);
await run("pnpm", ["build:electron"]);
await run(
  "pnpm",
  ["exec", "electron-builder", "--linux", "--publish", "never", "--config", "electron-builder.yml"],
  {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
    SOURCE_DATE_EPOCH: reproducibleTimestamp,
    TZ: "UTC",
    LC_ALL: "C",
  },
);

const appImageNames = (await readdir(artifactRoot))
  .filter((name) => /\.AppImage$/i.test(name));
if (appImageNames.length !== 1) {
  throw new Error("Expected exactly one AppImage artifact from the Linux build.");
}
await repackAppImage(
  join(artifactRoot, appImageNames[0]),
  join(artifactRoot, "linux-unpacked"),
);

await rm(join(artifactRoot, "builder-debug.yml"), { force: true });

const artifacts = [];
for (const name of (await readdir(artifactRoot)).sort()) {
  if (!/\.AppImage$/i.test(name)) continue;
  const path = join(artifactRoot, name);
  const info = await stat(path);
  if (!info.isFile()) continue;
  artifacts.push({
    file: name,
    sizeBytes: info.size,
    sha256: await sha256File(path),
  });
}

if (artifacts.length !== 1) {
  throw new Error("Expected exactly one AppImage artifact from the Linux build.");
}

const metadata = {
  formatVersion: 1,
  sourceCommit,
  sourceTreeClean: true,
  clientCommit: clientSource.commit,
  version: packageJson.version,
  electronVersion: electronPackage.version,
  platform: "linux",
  architecture: process.arch,
  targets: ["dir", "AppImage"],
  packageManager: `pnpm@${actualPnpmVersion}`,
  nodeVersion: process.version,
  sourceCommitTimestamp: reproducibleTimestamp,
  reproducibleBuild: true,
  lockfileSha256: sha256(lockfile),
  builderConfigSha256: sha256(builderConfig),
  artifacts,
};

await writeFile(
  join(releaseRoot, "build-metadata.json"),
  `${JSON.stringify(metadata, null, 2)}\n`,
);
console.log(`Wrote local build metadata to ${join(releaseRoot, "build-metadata.json")}`);
await run("pnpm", ["verify:package"]);
