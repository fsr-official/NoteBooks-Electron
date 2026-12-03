# NoteBooks Electron

The v2.6 desktop shell for the static NoteBooks-Client export. Electron should
package a pinned Client build rather than duplicate the reader. Its `server/`
source uses NoteBooks-Backend; its `local/` source keeps user-selected notes
on the device.

This repository is local-only during the current v2.6 work. No Git remote,
public release, signing certificate, auto-update channel, or deployment is
configured.

## Local development

The renderer is built from the pinned NoteBooks-Client commit in
`client-source.json`; its source is never copied into this repository.
`NOTEBOOKS_CLIENT_SOURCE` can point at another checkout only when that checkout
is at the exact pinned commit. The build reuses that checkout's `node_modules`,
archives the commit into an ignored temporary directory, and stages its static
export under `out/renderer/`.

```sh
pnpm install --allow-build electron --allow-build esbuild --allow-build electron-winstaller
pnpm build:client
pnpm build:electron
pnpm start
```

`pnpm dev` runs both build steps before launching Electron. The Backend API
defaults to the non-routable placeholder
`https://backend.example.invalid/api/v1/`. For a local test Backend, set
`NOTEBOOKS_BACKEND_API_BASE_URL` to a validated HTTPS URL ending in
`/api/v1/`; renderer requests cannot choose or override the destination.

The app's `server/` source is read-only and uses public indexes/content. The
`local/` source uses the folder selected in the desktop app. Local note edits
and snapshots remain in that folder and Electron's device-only `userData`;
PDFs are opened by the system viewer without sending their bytes to the API.

## Local Linux packaging

Create unsigned Linux packages and verify their contents locally:

```sh
pnpm package:local
pnpm verify:package
```

The command requires a clean source tree, enforces the pinned pnpm version and
frozen lockfile, builds the pinned Client export and Electron shell, then
creates `AppImage` and unpacked `dir` targets under the ignored `release/`
directory. Debian packaging is intentionally omitted from this Linux build
because this Fedora host lacks `libcrypt.so.1` required by the bundled FPM
Ruby runtime. The adjacent
`release/build-metadata.json` records the Electron source and Client commits,
Electron runtime and app versions, target, architecture, lock/config hashes,
and package checksums. The verifier checks
the packaged static `/`, `/local`, and `/read` routes and rejects bundled
source, tests, build scripts, environment files, and common secret patterns.
The Debian maintainer and homepage metadata use reserved `.invalid`
placeholders and must be replaced as part of any separately approved public
release.

Packaging is deliberately unsigned and local-only. Publishing is disabled
(`--publish never`), automatic macOS identity discovery is disabled, macOS
identity is unset, and Windows executable signing/editing is disabled.

## Signing and public releases

These local artifacts are not signed and are not suitable for public
distribution. No updater, signing certificate, release channel, or upload
target is configured. A public release requires separate explicit approval
and a reviewed release plan covering platform-specific signing, certificate
storage and access, provenance, artifact verification, update delivery, and
release permissions. Do not add signing credentials to this repository or
turn on publishing from the local packaging command. macOS and Windows
targets are configuration only; they have not been built or verified here.
