import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { app, dialog, shell, type BrowserWindow, type OpenDialogOptions } from "electron";
import type {
  DesktopLocalNote,
  DesktopLocalNoteContent,
  DesktopLocalPdf,
  DesktopNoteSnapshot,
  NoteFileChange,
  ServerNoteContent,
  ServerNoteIdentity,
} from "../shared/contracts.js";
import type { NoteSource } from "./note-source.js";

const STATE_FILE = "desktop-local-root.json";
const HISTORY_DIRECTORY = "local-note-history";
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_SCAN_FILES = 20_000;
const MAX_SNAPSHOTS_PER_NOTE = 100;
const MAX_HISTORY_BYTES = 100 * 1024 * 1024;
const NOTE_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);
const ALLOWED_EXTENSIONS = new Set([...NOTE_EXTENSIONS, ".pdf"]);

interface PersistedRoot {
  root: string | null;
}

interface SnapshotRecord extends DesktopNoteSnapshot {
  content: string;
}

function isWithinRoot(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function isSafeRelativePath(path: string): boolean {
  return path.length > 0
    && path.length <= 2048
    && !path.startsWith("/")
    && !path.includes("\\")
    && !path.includes("\0")
    && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function noteId(relativePath: string): string {
  return createHash("sha256").update(`notebooks-local-v1:${relativePath}`).digest("hex");
}

function titleFor(path: string): string {
  return basename(path, extname(path));
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export class LocalNoteSource implements NoteSource {
  readonly kind = "local" as const;
  private root: string | null = null;
  private watcher: FSWatcher[] = [];
  private watchGeneration = 0;
  private watchTimer: NodeJS.Timeout | null = null;
  onChange: ((change: NoteFileChange) => void) | null = null;
  private readonly statePath = join(app.getPath("userData"), STATE_FILE);
  private readonly historyPath = join(app.getPath("userData"), HISTORY_DIRECTORY);

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  async initialize(): Promise<void> {
    try {
      const state = JSON.parse(await readFile(this.statePath, "utf8")) as PersistedRoot;
      if (typeof state.root === "string") {
        const canonical = await realpath(state.root);
        if ((await stat(canonical)).isDirectory()) this.root = canonical;
      }
    } catch {
      this.root = null;
    }
    this.refreshWatcher();
  }

  async chooseRoot(): Promise<void> {
    const options: OpenDialogOptions = {
      title: "Choose a local notes folder",
      properties: ["openDirectory"],
    };
    const window = this.getWindow();
    const selection = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (selection.canceled || !selection.filePaths[0]) return;
    const canonical = await realpath(selection.filePaths[0]);
    if (!(await stat(canonical)).isDirectory()) throw new Error("The selected notes path is not a folder.");
    this.root = canonical;
    await this.persistRoot();
    this.refreshWatcher();
  }

  async list(): Promise<DesktopLocalNote[]> {
    return (await this.listEntries("notes")).map(({ path, id }) => ({
      id,
      path,
      title: titleFor(path),
    }));
  }

  async listPdfs(): Promise<DesktopLocalPdf[]> {
    return (await this.listEntries("pdf")).map(({ path, id }) => ({
      id,
      path,
      title: titleFor(path),
    }));
  }

  async read(identity: string | ServerNoteIdentity): Promise<DesktopLocalNoteContent | ServerNoteContent> {
    if (typeof identity !== "string") throw new Error("Local notes do not support server identities.");
    const id = identity;
    const entry = await this.findById(id, "notes");
    const content = await readFile(entry.absolutePath);
    if (content.byteLength > MAX_NOTE_BYTES) throw new Error("Local note exceeds the supported size limit.");
    return { id, path: entry.path, title: titleFor(entry.path), content: content.toString("utf8") };
  }

  async write(
    identity: string | ServerNoteIdentity,
    content: string,
  ): Promise<DesktopLocalNoteContent> {
    if (typeof identity !== "string") throw new Error("Local notes do not support server identities.");
    const id = identity;
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
      throw new Error("Local note content exceeds the supported size limit.");
    }
    const entry = await this.findById(id, "notes");
    const before = await readFile(entry.absolutePath, "utf8");
    if (before !== content) await this.createSnapshot(entry.path, id, before);
    await this.atomicWrite(entry.absolutePath, content);
    this.emitChange({ path: entry.path, kind: "changed" });
    return { id, path: entry.path, title: titleFor(entry.path), content };
  }

  async openPdf(id: string): Promise<void> {
    const entry = await this.findById(id, "pdf");
    const info = await stat(entry.absolutePath);
    if (info.size > MAX_PDF_BYTES) throw new Error("PDF exceeds the supported size limit.");
    const error = await shell.openPath(entry.absolutePath);
    if (error) throw new Error("The system could not open this local PDF.");
  }

  async choosePdf(): Promise<void> {
    const root = await this.getRoot();
    const options: OpenDialogOptions = {
      title: "Open a PDF from the selected notes folder",
      defaultPath: root,
      properties: ["openFile"],
      filters: [{ name: "PDF documents", extensions: ["pdf"] }],
    };
    const window = this.getWindow();
    const selection = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (selection.canceled || !selection.filePaths[0]) return;

    const selectedPath = resolve(selection.filePaths[0]);
    if (!isWithinRoot(root, selectedPath)) {
      throw new Error("Choose a PDF inside the selected local notes folder.");
    }
    const relativePath = toPosix(relative(root, selectedPath));
    if (!isSafeRelativePath(relativePath) || extname(relativePath).toLowerCase() !== ".pdf") {
      throw new Error("The selected file is not a supported local PDF.");
    }
    let current = root;
    for (const segment of relativePath.split("/")) {
      current = join(current, segment);
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error("Symbolic links are not allowed for local PDFs.");
      }
    }
    const canonical = await realpath(selectedPath);
    if (!isWithinRoot(root, canonical)) {
      throw new Error("Choose a PDF inside the selected local notes folder.");
    }
    const info = await stat(canonical);
    if (!info.isFile() || info.size > MAX_PDF_BYTES) {
      throw new Error("PDF exceeds the supported size limit.");
    }
    const error = await shell.openPath(canonical);
    if (error) throw new Error("The system could not open this local PDF.");
  }

  async listSnapshots(id: string): Promise<DesktopNoteSnapshot[]> {
    const entry = await this.findById(id, "notes");
    const files = await readdir(this.historyPath).catch(() => []);
    const snapshots: DesktopNoteSnapshot[] = [];
    for (const filename of files.filter((name) => name.endsWith(".json"))) {
      try {
        const record = JSON.parse(await readFile(join(this.historyPath, filename), "utf8")) as SnapshotRecord;
        if (
          record.noteId === id
          && record.path === entry.path
          && typeof record.createdAt === "string"
          && typeof record.content === "string"
        ) {
          snapshots.push({
            id: record.id,
            noteId: record.noteId,
            createdAt: record.createdAt,
            path: record.path,
          });
        }
      } catch {
        // Ignore partial or obsolete device-only history entries.
      }
    }
    return snapshots.sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 100);
  }

  async history(identity: string | ServerNoteIdentity): Promise<DesktopNoteSnapshot[]> {
    if (typeof identity !== "string") {
      throw new Error("Local note history requires a local note identifier.");
    }
    return this.listSnapshots(identity);
  }

  async restoreSnapshot(snapshotId: string): Promise<DesktopLocalNoteContent> {
    if (!/^[\da-f-]{36}$/i.test(snapshotId)) throw new Error("Invalid snapshot identifier.");
    const record = JSON.parse(
      await readFile(join(this.historyPath, `${snapshotId}.json`), "utf8"),
    ) as SnapshotRecord;
    if (
      record.id !== snapshotId
      || typeof record.noteId !== "string"
      || typeof record.path !== "string"
      || typeof record.content !== "string"
      || Buffer.byteLength(record.content, "utf8") > MAX_NOTE_BYTES
    ) throw new Error("The local snapshot is invalid.");
    const entry = await this.findById(record.noteId, "notes");
    if (entry.path !== record.path) throw new Error("The local snapshot does not match the selected note.");
    await this.createSnapshot(entry.path, record.noteId, await readFile(entry.absolutePath, "utf8"));
    await this.atomicWrite(entry.absolutePath, record.content);
    this.emitChange({ path: entry.path, kind: "changed" });
    return {
      id: record.noteId,
      path: entry.path,
      title: titleFor(entry.path),
      content: record.content,
    };
  }

  dispose(): void {
    this.clearWatcher();
  }

  private async persistRoot(): Promise<void> {
    await mkdir(app.getPath("userData"), { recursive: true });
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ root: this.root } satisfies PersistedRoot), { flag: "w" });
    await rename(temporary, this.statePath);
  }

  private async getRoot(): Promise<string> {
    if (!this.root) throw new Error("Choose a local notes folder first.");
    const canonical = await realpath(this.root);
    if (canonical !== this.root || !(await stat(canonical)).isDirectory()) {
      throw new Error("The selected local notes folder is no longer available.");
    }
    return canonical;
  }

  private async listEntries(kind: "notes" | "pdf"): Promise<Array<{ id: string; path: string; absolutePath: string }>> {
    const root = await this.getRoot();
    const result: Array<{ id: string; path: string; absolutePath: string }> = [];
    const pending = [root];
    let visited = 0;
    while (pending.length > 0 && visited < MAX_SCAN_FILES) {
      const directory = pending.pop();
      if (!directory) continue;
      const children = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (++visited > MAX_SCAN_FILES || child.name.startsWith(".")) continue;
        const absolutePath = join(directory, child.name);
        if (child.isSymbolicLink()) continue;
        if (child.isDirectory()) {
          pending.push(absolutePath);
          continue;
        }
        if (!child.isFile()) continue;
        const extension = extname(child.name).toLowerCase();
        if (kind === "notes" ? !NOTE_EXTENSIONS.has(extension) : extension !== ".pdf") continue;
        const path = toPosix(relative(root, absolutePath));
        if (!isSafeRelativePath(path)) continue;
        result.push({ id: noteId(path), path, absolutePath });
      }
    }
    return result.sort((left, right) => left.path.localeCompare(right.path));
  }

  private async findById(id: string, kind: "notes" | "pdf") {
    if (typeof id !== "string" || !/^[\da-f]{64}$/.test(id)) throw new Error("Invalid local note identifier.");
    const entry = (await this.listEntries(kind)).find((candidate) => candidate.id === id);
    if (!entry || !isSafeRelativePath(entry.path)) throw new Error("Local note was not found in the selected folder.");
    const root = await this.getRoot();
    let current = root;
    for (const segment of entry.path.split("/")) {
      current = join(current, segment);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("Symbolic links are not allowed in local notes.");
    }
    const canonical = await realpath(current);
    if (!isWithinRoot(root, canonical) || !(await stat(canonical)).isFile()) {
      throw new Error("Local note path is outside the selected folder.");
    }
    const info = await stat(canonical);
    const limit = kind === "pdf" ? MAX_PDF_BYTES : MAX_NOTE_BYTES;
    if (info.size > limit) throw new Error("Local file exceeds the supported size limit.");
    return { ...entry, absolutePath: canonical };
  }

  private async createSnapshot(path: string, id: string, content: string): Promise<void> {
    await mkdir(this.historyPath, { recursive: true });
    const record: SnapshotRecord = {
      id: randomUUID(),
      noteId: id,
      createdAt: new Date().toISOString(),
      path,
      content,
    };
    const destination = join(this.historyPath, `${record.id}.json`);
    const temporary = `${destination}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { flag: "wx" });
    await rename(temporary, destination);
    await this.trimHistory(id);
  }

  private async trimHistory(noteIdValue: string): Promise<void> {
    const files = await readdir(this.historyPath).catch(() => []);
    const records: Array<{ path: string; noteId: string; createdAt: string; size: number }> = [];
    for (const filename of files.filter((name) => name.endsWith(".json"))) {
      const path = join(this.historyPath, filename);
      try {
        const [record, info] = await Promise.all([
          readFile(path, "utf8").then((value) => JSON.parse(value) as SnapshotRecord),
          stat(path),
        ]);
        if (typeof record.noteId === "string" && typeof record.createdAt === "string") {
          records.push({ path, noteId: record.noteId, createdAt: record.createdAt, size: info.size });
        }
      } catch {
        // Ignore invalid history entries.
      }
    }
    records.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    let totalBytes = records.reduce((sum, record) => sum + record.size, 0);
    const remove = new Set<string>();
    let noteCount = records.filter((record) => record.noteId === noteIdValue).length;
    for (const record of records) {
      if (noteCount <= MAX_SNAPSHOTS_PER_NOTE) break;
      if (record.noteId !== noteIdValue) continue;
      remove.add(record.path);
      totalBytes -= record.size;
      noteCount -= 1;
    }
    for (const record of records) {
      if (totalBytes <= MAX_HISTORY_BYTES) break;
      if (remove.has(record.path)) continue;
      remove.add(record.path);
      totalBytes -= record.size;
    }
    await Promise.all([...remove].map((path) => rm(path, { force: true })));
  }

  private async atomicWrite(target: string, content: string): Promise<void> {
    const temporary = join(
      resolve(target, ".."),
      `.${basename(target)}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private refreshWatcher(): void {
    this.clearWatcher();
    const generation = this.watchGeneration;
    void this.getRoot().then(async (root) => {
      const folders = [root];
      const watchers: FSWatcher[] = [];
      while (folders.length > 0 && folders.length < MAX_SCAN_FILES) {
        if (generation !== this.watchGeneration) break;
        const folder = folders.pop();
        if (!folder) continue;
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".")) {
            folders.push(join(folder, entry.name));
          }
        }
        try {
          watchers.push(watch(folder, (_event, filename) => {
            const name = filename?.toString();
            const relativePath = name ? toPosix(relative(root, join(folder, name))) : "";
            const extension = extname(relativePath).toLowerCase();
            if (ALLOWED_EXTENSIONS.has(extension) && isSafeRelativePath(relativePath)) {
              this.emitChange({ path: relativePath, kind: "unknown" });
            }
            if (this.watchTimer) clearTimeout(this.watchTimer);
            this.watchTimer = setTimeout(() => this.refreshWatcher(), 220);
          }));
        } catch {
          // A folder that cannot be watched remains safely readable.
        }
      }
      if (generation !== this.watchGeneration) {
        for (const watcher of watchers) watcher.close();
        return;
      }
      this.watcher = watchers;
    }).catch(() => undefined);
  }

  private clearWatcher(): void {
    this.watchGeneration += 1;
    for (const watcher of this.watcher) watcher.close();
    this.watcher = [];
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
  }

  private emitChange(change: NoteFileChange): void {
    this.onChange?.(change);
  }

  async getRootPath(): Promise<string> {
    return this.getRoot();
  }
}
