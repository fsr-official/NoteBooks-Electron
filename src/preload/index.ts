import { contextBridge, ipcRenderer } from "electron";
import type {
  DesktopLocalNote,
  DesktopLocalNoteContent,
  DesktopLocalPdf,
  DesktopNoteSnapshot,
  NoteFileChange,
  NotebooksDesktopBridge,
} from "../shared/contracts.js";

const bridge: NotebooksDesktopBridge = {
  chooseLocalNotes: () => ipcRenderer.invoke("local-notes:choose") as Promise<void>,
  listLocalNotes: () => ipcRenderer.invoke("local-notes:list") as Promise<DesktopLocalNote[]>,
  readLocalNote: (id) => ipcRenderer.invoke("local-notes:read", id) as Promise<DesktopLocalNoteContent>,
  writeLocalNote: (id, content) =>
    ipcRenderer.invoke("local-notes:write", id, content) as Promise<DesktopLocalNoteContent>,
  listSnapshots: (noteId) =>
    ipcRenderer.invoke("local-notes:snapshots", noteId) as Promise<DesktopNoteSnapshot[]>,
  restoreSnapshot: (snapshotId) =>
    ipcRenderer.invoke("local-notes:restore", snapshotId) as Promise<DesktopLocalNoteContent>,
  openLocalPdf: (id) => ipcRenderer.invoke("local-notes:pdf-open", id) as Promise<void>,
  listLocalPdfs: () => ipcRenderer.invoke("local-notes:pdf-list") as Promise<DesktopLocalPdf[]>,
  onLocalNotesChanged(listener) {
    if (typeof listener !== "function") throw new TypeError("A change listener is required.");
    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (
        typeof value === "object"
        && value !== null
        && "path" in value
        && typeof value.path === "string"
        && "kind" in value
        && ["added", "changed", "removed", "unknown"].includes(String(value.kind))
      ) listener(value as NoteFileChange);
    };
    ipcRenderer.on("local-notes:changed", handler);
    return () => ipcRenderer.removeListener("local-notes:changed", handler);
  },
};

contextBridge.exposeInMainWorld("notebooksDesktop", bridge);
