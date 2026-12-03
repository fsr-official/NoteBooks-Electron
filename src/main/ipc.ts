import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { LocalNoteSource } from "./local-source.js";
import type { NotebooksDesktopBridge, NoteFileChange } from "../shared/contracts.js";
import type { BrowserWindow } from "electron";

const TRUSTED_ORIGIN = "app://notebooks";
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const registeredChannels = [
  "local-notes:choose",
  "local-notes:list",
  "local-notes:read",
  "local-notes:write",
  "local-notes:snapshots",
  "local-notes:restore",
  "local-notes:pdf-list",
  "local-notes:pdf-open",
] as const;

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) throw new Error("Untrusted IPC frame.");
  let url: URL;
  try {
    url = new URL(frame.url);
  } catch {
    throw new Error("Untrusted IPC sender.");
  }
  if (
    url.origin !== TRUSTED_ORIGIN
    || url.protocol !== "app:"
    || url.hostname !== "notebooks"
    || url.username
    || url.password
    || url.port
  ) throw new Error("Untrusted IPC sender.");
}

function noteId(value: unknown): string {
  if (typeof value !== "string" || !/^[\da-f]{64}$/.test(value)) {
    throw new Error("Invalid local note identifier.");
  }
  return value;
}

export function registerLocalNoteIpc(
  localSource: LocalNoteSource,
  getWindow: () => BrowserWindow | null,
): void {
  const handlers: Record<(typeof registeredChannels)[number], (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown> = {
    "local-notes:choose": async () => localSource.chooseRoot(),
    "local-notes:list": async () => localSource.list(),
    "local-notes:read": async (_event, id) => localSource.read(noteId(id)),
    "local-notes:write": async (_event, id, content) => {
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) {
        throw new Error("Local note content exceeds the supported size limit.");
      }
      return localSource.write(noteId(id), content);
    },
    "local-notes:snapshots": async (_event, id) => localSource.listSnapshots(noteId(id)),
    "local-notes:restore": async (_event, snapshotId) => {
      if (typeof snapshotId !== "string" || !/^[\da-f-]{36}$/i.test(snapshotId)) {
        throw new Error("Invalid snapshot identifier.");
      }
      return localSource.restoreSnapshot(snapshotId);
    },
    "local-notes:pdf-list": async () => localSource.listPdfs(),
    "local-notes:pdf-open": async (_event, id) => localSource.openPdf(noteId(id)),
  };
  for (const channel of registeredChannels) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedSender(event);
      return handlers[channel](event, ...args);
    });
  }
  localSource.onChange = (change: NoteFileChange) => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send("local-notes:changed", change);
  };
}

export type DesktopBridge = NotebooksDesktopBridge;
