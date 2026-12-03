import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createReadStream } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const releaseRoot = join(projectRoot, "release");
const artifactRoot = join(releaseRoot, "artifacts");
const unpackedRoot = join(artifactRoot, "linux-unpacked");
const appAsar = join(unpackedRoot, "resources", "app.asar");
const metadata = JSON.parse(await readFile(join(releaseRoot, "build-metadata.json"), "utf8"));
const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
const clientSource = JSON.parse(await readFile(join(projectRoot, "client-source.json"), "utf8"));
const electronPackage = JSON.parse(await readFile(join(projectRoot, "node_modules", "electron", "package.json"), "utf8"));
const lockfile = await readFile(join(projectRoot, "pnpm-lock.yaml"));
const builderConfig = await readFile(join(projectRoot, "electron-builder.yml"));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

assert(metadata.formatVersion === 1, "Unsupported or missing build metadata.");
assert(metadata.version === packageJson.version, "Packaged version does not match package.json.");
assert(metadata.electronVersion === electronPackage.version, "Electron runtime version differs from build metadata.");
assert(metadata.lockfileSha256 === sha256(lockfile), "Lockfile hash differs from build metadata.");
assert(metadata.builderConfigSha256 === sha256(builderConfig), "Builder config hash differs from build metadata.");
assert(metadata.sourceTreeClean === true, "Packages must be built from a clean source commit.");
assert(metadata.platform === "linux", "The metadata is not for a Linux package.");
assert(metadata.architecture === process.arch, "The package architecture differs from this host.");
assert(metadata.sourceCommit && /^[0-9a-f]{40}$/i.test(metadata.sourceCommit), "Missing source commit.");
assert(metadata.clientCommit && /^[0-9a-f]{40}$/i.test(metadata.clientCommit), "Missing pinned Client commit.");
assert(
  metadata.clientCommit.toLowerCase() === clientSource.commit.toLowerCase(),
  "Build metadata Client commit differs from client-source.json.",
);
assert(metadata.targets.join(",") === "dir,AppImage", "Unexpected Linux package targets.");
assert(await exists(unpackedRoot), "electron-builder linux-unpacked directory is missing.");
assert(await exists(appAsar), "Packaged resources/app.asar is missing.");

const rootRequire = createRequire(join(projectRoot, "package.json"));
const builderRequire = createRequire(rootRequire.resolve("electron-builder"));
const asar = builderRequire("@electron/asar");
const entries = asar.listPackage(appAsar).map((entry) => entry.replaceAll("\\", "/").replace(/^\/+/, ""));
const entrySet = new Set(entries);

for (const requiredPath of [
  "package.json",
  "dist/main/index.js",
  "dist/preload/index.js",
  "out/renderer/index.html",
  "out/renderer/local.html",
  "out/renderer/read.html",
]) {
  assert(entrySet.has(requiredPath), `Package is missing ${requiredPath}.`);
}

const forbiddenPaths = entries.filter((entry) =>
  /(^|\/)(?:src|test|scripts|node_modules)(?:\/|$)/i.test(entry)
  || /(^|\/)\.env(?:\.[^/]*)?$/i.test(entry)
  || /(^|\/)(?:client-source\.json|pnpm-lock\.yaml|electron-builder\.yml)$/i.test(entry)
  || /(^|\/)release(?:\/|$)/i.test(entry),
);
assert(forbiddenPaths.length === 0, `Forbidden package paths: ${forbiddenPaths.join(", ")}`);

const readerSourceEntries = entries.filter((entry) => /(?:chapter-reader|obsidian-markdown-it)/i.test(entry));
const readerNames = new Set();
for (const entry of readerSourceEntries) {
  assert(entry.startsWith("out/renderer/"), `Reader source is outside the static export: ${entry}`);
  const name = entry.split("/").at(-1);
  assert(!readerNames.has(name), `Reader source is duplicated in the package: ${name}`);
  readerNames.add(name);
}

const outEntries = entries.filter((entry) => entry.startsWith("out/"));
const outRoots = new Set(outEntries.map((entry) => entry.slice("out/".length).split("/")[0]));
assert(
  outRoots.size === 1
    && outRoots.has("renderer"),
  "Expected exactly one static renderer export.",
);

const requiredHtml = [
  "out/renderer/index.html",
  "out/renderer/local.html",
  "out/renderer/read.html",
];
for (const path of requiredHtml) {
  const html = asar.extractFile(appAsar, path).toString("utf8");
  assert(html.length > 0 && /<html[\s>]/i.test(html), `${path} is not a static HTML entry point.`);
}

const secretPatterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/i,
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|password)\b["']?\s*[:=]\s*["'][^"'\\\s]{24,}["']/i,
];
const textExtensions = /\.(?:html?|css|js|json|mjs|cjs|svg|txt|xml|webmanifest)$/i;
const secretMatches = [];

for (const entry of entries) {
  if (!textExtensions.test(entry)) continue;
  const content = asar.extractFile(appAsar, entry).toString("utf8");
  for (const pattern of secretPatterns) {
    if (pattern.test(content)) {
      secretMatches.push(`${entry} (${pattern})`);
      break;
    }
  }
}
assert(secretMatches.length === 0, `Potential secret values found: ${secretMatches.join(", ")}`);

const packagedPackage = JSON.parse(asar.extractFile(appAsar, "package.json").toString("utf8"));
assert(packagedPackage.version === packageJson.version, "The app.asar package version is incorrect.");
assert(packagedPackage.main === "dist/main/index.js", "The app.asar main entry is incorrect.");

const artifactFiles = (await readdir(artifactRoot))
  .filter((name) => /\.AppImage$/i.test(name))
  .sort();
assert(artifactFiles.filter((name) => name.endsWith(".AppImage")).length === 1, "Expected exactly one AppImage artifact.");
const artifactMetadataFiles = metadata.artifacts.map((artifact) => artifact.file);
const artifactMetadataFileSet = new Set(artifactMetadataFiles);
assert(
  artifactMetadataFiles.length === artifactFiles.length
    && artifactMetadataFileSet.size === artifactFiles.length
    && artifactFiles.every((name) => artifactMetadataFileSet.has(name)),
  "Artifact metadata does not match output files.",
);

for (const artifact of metadata.artifacts) {
  const path = join(artifactRoot, artifact.file);
  const info = await stat(path);
  assert(info.isFile(), `Artifact is not a file: ${artifact.file}`);
  assert(info.size === artifact.sizeBytes, `Artifact size changed: ${artifact.file}`);
  assert(await sha256File(path) === artifact.sha256, `Artifact checksum changed: ${artifact.file}`);
}

const currentSourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: projectRoot,
  encoding: "utf8",
})
  .trim();
assert(metadata.sourceCommit === currentSourceCommit, "Build metadata source commit differs from HEAD.");

console.log("Package verification: PASS");
console.log(`  Version: ${metadata.version}`);
console.log(`  Electron: ${metadata.electronVersion}`);
console.log(`  Architecture: ${metadata.architecture}`);
console.log(`  Target: ${metadata.platform} (${metadata.targets.join(", ")})`);
console.log(`  Source commit: ${metadata.sourceCommit} (clean)`);
console.log(`  Pinned Client: ${metadata.clientCommit}`);
console.log(`  Artifacts: ${artifactFiles.join(", ")}`);
