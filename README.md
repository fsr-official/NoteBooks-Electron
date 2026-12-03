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
pnpm install --allow-build electron --allow-build esbuild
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
