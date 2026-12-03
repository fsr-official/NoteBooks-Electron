import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootRequire = createRequire(join(projectRoot, "package.json"));
const builderRequire = createRequire(rootRequire.resolve("electron-builder"));
const asar = builderRequire("@electron/asar");
const fixtureRoots = new Set();
const requiredPaths = [
  "package.json",
  "dist/main/index.js",
  "dist/preload/index.js",
  "out/renderer/index.html",
  "out/renderer/local.html",
  "out/renderer/read.html",
];
const defaultAsarFiles = {
  "package.json": JSON.stringify({ version: "0.1.0", main: "dist/main/index.js" }),
  "dist/main/index.js": "main process fixture",
  "dist/preload/index.js": "preload fixture",
  "out/renderer/index.html": "<!doctype html><html><body>home</body></html>",
  "out/renderer/local.html": "<!doctype html><html><body>local</body></html>",
  "out/renderer/read.html": "<!doctype html><html><body>reader</body></html>",
};

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function createVerifierFixture({
  additionalFiles = {},
  omittedFiles = [],
  tamperArtifact,
  artifactMetadata,
  clientCommit,
} = {}) {
  const fixtureRoot = await mkdtemp(join(projectRoot, "test", ".verify-package-fixture-"));
  fixtureRoots.add(fixtureRoot);

  const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  const electronPackage = JSON.parse(
    await readFile(join(projectRoot, "node_modules", "electron", "package.json"), "utf8"),
  );
  const clientSource = JSON.parse(await readFile(join(projectRoot, "client-source.json"), "utf8"));
  const lockfile = await readFile(join(projectRoot, "pnpm-lock.yaml"));
  const builderConfig = await readFile(join(projectRoot, "electron-builder.yml"));
  const gitDirectory = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
    cwd: projectRoot,
    encoding: "utf8",
  }).trim();

  await mkdir(join(fixtureRoot, "scripts"), { recursive: true });
  await mkdir(join(fixtureRoot, "release", "artifacts", "linux-unpacked", "resources"), {
    recursive: true,
  });
  await writeFile(join(fixtureRoot, ".git"), `gitdir: ${gitDirectory}\n`);
  await writeFile(join(fixtureRoot, "package.json"), JSON.stringify(packageJson));
  await writeFile(
    join(fixtureRoot, "client-source.json"),
    JSON.stringify(clientSource),
  );
  await writeFile(join(fixtureRoot, "pnpm-lock.yaml"), lockfile);
  await writeFile(join(fixtureRoot, "electron-builder.yml"), builderConfig);
  await writeFile(
    join(fixtureRoot, "scripts", "verify-package.mjs"),
    await readFile(join(projectRoot, "scripts", "verify-package.mjs")),
  );
  await symlink(join(projectRoot, "node_modules"), join(fixtureRoot, "node_modules"), "dir");

  const asarSource = join(fixtureRoot, "asar-source");
  const asarPath = join(
    fixtureRoot,
    "release",
    "artifacts",
    "linux-unpacked",
    "resources",
    "app.asar",
  );
  const files = { ...defaultAsarFiles, ...additionalFiles };
  for (const [path, content] of Object.entries(files)) {
    if (omittedFiles.includes(path)) continue;
    const filePath = join(asarSource, path);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }
  await asar.createPackage(asarSource, asarPath);

  const artifactContents = {
    "NoteBooks-fixture.AppImage": Buffer.from("fixture AppImage payload"),
  };
  const artifactRecords = [];
  for (const [file, content] of Object.entries(artifactContents)) {
    const artifactPath = join(fixtureRoot, "release", "artifacts", file);
    await writeFile(artifactPath, content);
    artifactRecords.push({ file, sizeBytes: content.length, sha256: sha256(content) });
  }

  const metadata = {
    formatVersion: 1,
    sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf8",
    }).trim(),
    sourceTreeClean: true,
    clientCommit: clientCommit ?? clientSource.commit,
    version: packageJson.version,
    electronVersion: electronPackage.version,
    platform: "linux",
    architecture: process.arch,
    targets: ["dir", "AppImage"],
    packageManager: packageJson.packageManager,
    nodeVersion: process.version,
    lockfileSha256: sha256(lockfile),
    builderConfigSha256: sha256(builderConfig),
    artifacts: artifactMetadata ?? artifactRecords,
  };
  await writeFile(
    join(fixtureRoot, "release", "build-metadata.json"),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );

  if (tamperArtifact) {
    const original = artifactContents[tamperArtifact];
    await writeFile(
      join(fixtureRoot, "release", "artifacts", tamperArtifact),
      Buffer.alloc(original.length, 0x78),
    );
  }

  return fixtureRoot;
}

async function runVerifier(fixtureRoot) {
  return spawnSync(process.execPath, [join(fixtureRoot, "scripts", "verify-package.mjs")], {
    cwd: fixtureRoot,
    encoding: "utf8",
    timeout: 15_000,
  });
}

afterEach(async () => {
  await Promise.all([...fixtureRoots].map((path) => rm(path, { recursive: true, force: true })));
  fixtureRoots.clear();
});

describe("local Electron packaging configuration", () => {
  it("disables signing and publishing and uses an explicit runtime-only file allowlist", async () => {
    const builderConfig = await readFile(join(projectRoot, "electron-builder.yml"), "utf8");
    const fileBlock = builderConfig.match(/^files:\n((?:[ \t]+-[^\n]*\n)+)/m)?.[1];

    expect(builderConfig).toMatch(/^forceCodeSigning:\s*false\s*$/m);
    expect(builderConfig).toMatch(/^publish:\s*null\s*$/m);
    expect(builderConfig).toMatch(/^  identity:\s*null\s*$/m);
    expect(builderConfig).toMatch(/^  signAndEditExecutable:\s*false\s*$/m);
    expect(fileBlock?.match(/^\s+-\s+(.+)$/gm)?.map((line) => line.replace(/^\s+-\s+/, "")))
      .toEqual(["dist/**/*", "out/renderer/**/*", "package.json"]);
    expect(builderConfig).toMatch(/^  output:\s*release\/artifacts\s*$/m);

    const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
    const packageScript = await readFile(join(projectRoot, "scripts", "package-local.mjs"), "utf8");
    expect(packageJson.scripts["package:local"]).toBe("node scripts/package-local.mjs");
    expect(packageScript).toContain('"--publish", "never"');
    expect(packageScript).toContain('CSC_IDENTITY_AUTO_DISCOVERY: "false"');
  });

  it("requires a clean source tree and packages the exact pinned Client commit for Linux", async () => {
    const packageScript = await readFile(join(projectRoot, "scripts", "package-local.mjs"), "utf8");
    const clientBuildScript = await readFile(join(projectRoot, "scripts", "build-client.mjs"), "utf8");
    const clientSource = JSON.parse(await readFile(join(projectRoot, "client-source.json"), "utf8"));
    const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));

    expect(packageScript).toContain('"status", "--porcelain", "--untracked-files=all"');
    expect(packageScript).toContain('line !== "?? pnpm-workspace.yaml"');
    expect(packageScript).toContain("if (sourceStatus.length > 0)");
    expect(packageScript).toContain('"--frozen-lockfile"');
    expect(packageScript).toContain('["build:client"]');
    expect(packageScript).toContain('["build:electron"]');
    expect(packageScript).toContain('"--linux", "--publish", "never"');
    expect(packageScript).toContain('SOURCE_DATE_EPOCH: reproducibleTimestamp');
    expect(packageScript).toContain('TZ: "UTC"');
    expect(packageScript).toContain('LC_ALL: "C"');
    expect(packageScript).toContain('"electron-builder"');
    expect(packageScript).toContain("clientSource.commit");
    expect(clientBuildScript).toContain('git("rev-parse", "HEAD")');
    expect(clientBuildScript).toContain("actualCommit !== expectedCommit");
    expect(clientBuildScript).toContain('"archive", expectedCommit');
    expect(clientBuildScript).toContain("join(outputRoot, `.client-build-${expectedCommit}`)");
    expect(clientBuildScript).toContain("environment.NOTEBOOKS_BUILD_ID = expectedCommit");
    expect(clientSource.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(packageJson.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  });

  it("re-packs the AppImage with source-epoch SquashFS and preserves its runtime prefix", async () => {
    const packageScript = await readFile(join(projectRoot, "scripts", "package-local.mjs"), "utf8");

    expect(packageScript).toContain('"show", "-s", "--format=%ct", sourceCommit');
    expect(packageScript).toContain('const reproducibleTimestamp = /^\\d+$/.test(sourceCommitTimestamp)');
    expect(packageScript).toContain('? sourceCommitTimestamp\n  : "0";');
    expect(packageScript).toContain('execFileSync(appImagePath, ["--appimage-offset"]');
    expect(packageScript).toContain('if (!/^\\d+$/.test(offsetText))');
    expect(packageScript).toContain('if (!Number.isSafeInteger(offset) || offset <= 0)');

    expect(packageScript).toContain('"mksquashfs"');
    expect(packageScript).toContain('"-noappend"');
    expect(packageScript).toContain('"-comp",\n      "gzip"');
    expect(packageScript).toContain('"-b",\n      "131072"');
    expect(packageScript).toContain('"-no-fragments"');
    expect(packageScript).toContain('"-no-xattrs"');
    expect(packageScript).toContain('"-all-root"');
    expect(packageScript).toContain('"-repro-time",\n      reproducibleTimestamp');
    expect(packageScript).toContain('LC_ALL: "C"');
    expect(packageScript).toContain('TZ: "UTC"');

    expect(packageScript).toContain(
      'createReadStream(appImagePath, { start: 0, end: offset - 1 })',
    );
    expect(packageScript).toContain('createReadStream(squashfsPath)');
    expect(packageScript).toContain('createWriteStream(repackedPath, { mode: 0o755 })');
    expect(packageScript).toContain('await chmod(repackedPath, 0o755)');
    expect(packageScript).toContain('await rename(repackedPath, appImagePath)');
    expect(packageScript).toContain('await rm(temporaryRoot, { recursive: true, force: true })');
  });
});

describe("packaged Electron verifier", () => {
  it("accepts a package with the required Electron runtime and static route files", async () => {
    const fixture = await createVerifierFixture();
    const result = await runVerifier(fixture);

    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("Package verification: PASS");
    expect(result.stdout).toContain("NoteBooks-fixture.AppImage");
  });

  it.each(requiredPaths.map((path) => [path]))(
    "rejects a package missing required path %s",
    async (path) => {
      const fixture = await createVerifierFixture({ omittedFiles: [path] });
      const result = await runVerifier(fixture);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`Package is missing ${path}.`);
    },
  );

  it("rejects source, test, env, lockfile, config, and release paths in app.asar", async () => {
    const forbiddenFiles = {
      "src/main/index.ts": "source",
      "test/package.test.js": "test",
      "scripts/package-local.mjs": "packaging script",
      "node_modules/example/index.js": "dependency",
      ".env": "local env",
      ".env.production": "production env",
      "pnpm-lock.yaml": "lockfile",
      "electron-builder.yml": "builder config",
      "client-source.json": "client pin",
      "release/build-metadata.json": "release metadata",
    };
    const fixture = await createVerifierFixture({ additionalFiles: forbiddenFiles });
    const result = await runVerifier(fixture);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Forbidden package paths:");
  });

  it("rejects a second renderer export outside out/renderer", async () => {
    const fixture = await createVerifierFixture({
      additionalFiles: { "out/alternate-renderer/index.html": "<html>second renderer</html>" },
    });
    const result = await runVerifier(fixture);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Expected exactly one static renderer export.");
  });

  it.each([
    ["private key", "-----BEGIN RSA PRIVATE KEY-----"],
    ["AWS access key", `AKIA${"A".repeat(16)}`],
    ["GitHub token", `ghp_${"a".repeat(24)}`],
    ["API token", `sk-${"a".repeat(24)}`],
    ["Bearer token", `Bearer ${"a".repeat(24)}`],
    ["credential assignment", `api_key="${"a".repeat(24)}"`],
  ])("rejects a text secret pattern (%s)", async (_name, secret) => {
    const fixture = await createVerifierFixture({
      additionalFiles: { "out/renderer/static.js": `const credential = "${secret}";` },
    });
    const result = await runVerifier(fixture);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Potential secret values found:");
  });

  it("detects a changed AppImage checksum", async () => {
    const artifact = "NoteBooks-fixture.AppImage";
    const fixture = await createVerifierFixture({ tamperArtifact: artifact });
    const result = await runVerifier(fixture);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Artifact checksum changed: ${artifact}`);
  });

  it("requires metadata checksums to cover the generated AppImage", async () => {
    const fixture = await createVerifierFixture({
      artifactMetadata: [
        {
          file: "NoteBooks-fixture.AppImage",
          sizeBytes: Buffer.byteLength("fixture AppImage payload"),
          sha256: sha256(Buffer.from("fixture AppImage payload")),
        },
        {
          file: "NoteBooks-fixture.AppImage",
          sizeBytes: Buffer.byteLength("fixture AppImage payload"),
          sha256: sha256(Buffer.from("fixture AppImage payload")),
        },
      ],
    });
    const result = await runVerifier(fixture);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Artifact metadata does not match output files.");
  });

  it("rejects metadata whose Client commit differs from client-source.json", async () => {
    const fixture = await createVerifierFixture({
      clientCommit: "0".repeat(40),
    });
    const result = await runVerifier(fixture);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Build metadata Client commit differs from client-source.json.");
  });
});
