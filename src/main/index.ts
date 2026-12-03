import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import { registerLocalNoteIpc } from "./ipc.js";
import { APP_ORIGIN, registerAppProtocol, registerAppProtocolScheme } from "./protocol.js";
import { createNoteSources } from "./note-source.js";

registerAppProtocolScheme();
app.setName("NoteBooks");

let mainWindow: BrowserWindow | null = null;
const noteSources = createNoteSources(() => mainWindow);
const localSource = noteSources.local;

function isTrustedAppUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "app:"
      && url.hostname === "notebooks"
      && !url.username
      && !url.password
      && !url.port;
  } catch {
    return false;
  }
}

function openValidatedExternalLink(value: string): void {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname && !url.username && !url.password) {
      void shell.openExternal(url.toString());
    }
  } catch {
    // Invalid external destinations are ignored.
  }
}

async function createWindow(): Promise<void> {
  const preload = join(__dirname, "../preload/index.js");
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.webContents.on("will-navigate", (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) {
      event.preventDefault();
      openValidatedExternalLink(navigationUrl);
    }
  });
  mainWindow.webContents.on("will-redirect", (event, navigationUrl) => {
    if (!isTrustedAppUrl(navigationUrl)) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openValidatedExternalLink(url);
    return { action: "deny" };
  });
  mainWindow.on("closed", () => { mainWindow = null; });
  await mainWindow.loadURL(APP_ORIGIN);
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  registerAppProtocol(session.defaultSession, join(app.getAppPath(), "out", "renderer"));
  await localSource.initialize();
  registerLocalNoteIpc(localSource, () => mainWindow);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "File",
      submenu: [
        {
          label: "Open Local PDF…",
          accelerator: "CmdOrCtrl+O",
          click: () => {
            void localSource.choosePdf().catch((error: unknown) => {
              const message = error instanceof Error ? error.message : "The PDF could not be opened.";
              dialog.showErrorBox("Unable to open local PDF", message);
            });
          },
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
  ]));
  await createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}).catch((error: unknown) => {
  console.error("Unable to start NoteBooks Desktop.", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => localSource.dispose());
