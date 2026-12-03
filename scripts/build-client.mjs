import { spawn } from "node:child_process";
import { cp, mkdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(await readFile(join(projectRoot, "client-source.json"), "utf8"));
const clientRoot = resolve(process.env.NOTEBOOKS_CLIENT_SOURCE || config.defaultPath);
const expectedCommit = config.commit;
const outputRoot = join(projectRoot, "out");
await mkdir(outputRoot, { recursive: true });
// A commit-specific path keeps Webpack's generated module IDs stable.
const buildRoot = join(outputRoot, `.client-build-${expectedCommit}`);
const checkoutModules = join(clientRoot, "node_modules");

function buildEnvironment() {
  const allowedVariables = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "TMP",
    "TEMP",
    "TMPDIR",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
    "LC_ALL",
    "CI",
  ];
  const environment = {};
  for (const name of allowedVariables) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  environment.NODE_ENV = "production";
  environment.NOTEBOOKS_BUILD_ID = expectedCommit;
  environment.NEXT_PUBLIC_NOTEBOOKS_API_BASE_URL = "app://notebooks/api/v1/";
  return environment;
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} exited with status ${code}`));
    });
  });
}

async function git(...args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["-C", clientRoot, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(`git ${args[0]} exited with status ${code}`));
    });
  });
}

try {
  const resolvedRoot = await realpath(clientRoot);
  if (!expectedCommit || !/^[0-9a-f]{40}$/i.test(expectedCommit)) {
    throw new Error("client-source.json must contain a full pinned Client commit.");
  }
  const actualCommit = await git("rev-parse", "HEAD");
  if (actualCommit !== expectedCommit) {
    throw new Error(`Client checkout must be at ${expectedCommit}; found ${actualCommit}.`);
  }
  await realpath(checkoutModules);
  await rm(buildRoot, { recursive: true, force: true });
  await mkdir(buildRoot, { recursive: true });

  await new Promise((resolvePromise, reject) => {
    const archive = spawn("git", ["-C", resolvedRoot, "archive", expectedCommit], { stdio: ["ignore", "pipe", "inherit"] });
    const extract = spawn("tar", ["-x", "-C", buildRoot], { stdio: ["pipe", "inherit", "inherit"] });
    archive.stdout.pipe(extract.stdin);
    archive.once("error", reject);
    extract.once("error", reject);
    archive.once("exit", (code) => {
      if (code !== 0) reject(new Error(`git archive exited with status ${code}`));
    });
    extract.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`tar extraction exited with status ${code}`));
    });
  });

  await symlink(
    checkoutModules,
    join(buildRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const nextBin = join(checkoutModules, "next", "dist", "bin", "next");
  await run(process.execPath, [nextBin, "build", "--webpack"], {
    cwd: buildRoot,
    env: buildEnvironment(),
  });

  const builtOutput = join(buildRoot, "out");
  const stagedOutput = join(outputRoot, "renderer");
  await rm(stagedOutput, { recursive: true, force: true });
  await cp(builtOutput, stagedOutput, { recursive: true });
  console.log(`Staged pinned Client export at ${stagedOutput}`);
} finally {
  await rm(buildRoot, { recursive: true, force: true });
}
