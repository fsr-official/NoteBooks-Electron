export interface DesktopLocalNote {
  id: string;
  path: string;
  title?: string;
}

export interface DesktopLocalNoteContent extends DesktopLocalNote {
  content: string;
}

export interface DesktopNoteSnapshot {
  id: string;
  noteId: string;
  createdAt: string;
  path: string;
}

export interface DesktopLocalPdf {
  id: string;
  path: string;
  title: string;
}

export interface NoteFileChange {
  path: string;
  kind: "added" | "changed" | "removed" | "unknown";
}

export interface NotebooksDesktopBridge {
  chooseLocalNotes(): Promise<void>;
  listLocalNotes(): Promise<DesktopLocalNote[]>;
  readLocalNote(id: string): Promise<DesktopLocalNoteContent>;
  writeLocalNote(id: string, content: string): Promise<DesktopLocalNoteContent>;
  listSnapshots(noteId: string): Promise<DesktopNoteSnapshot[]>;
  restoreSnapshot(snapshotId: string): Promise<DesktopLocalNoteContent>;
  openLocalPdf(id: string): Promise<void>;
  listLocalPdfs(): Promise<DesktopLocalPdf[]>;
  onLocalNotesChanged(listener: (change: NoteFileChange) => void): () => void;
}

declare global {
  interface Window {
    notebooksDesktop?: NotebooksDesktopBridge;
  }
}

export interface ServerNoteIdentity {
  owner: string;
  repo: string;
  path: string;
}

export interface ServerNoteContent extends ServerNoteIdentity {
  content: string;
  contentType: string;
  branch: string;
  fileSha: string;
  contentSha256: string;
}
