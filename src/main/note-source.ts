import type { BrowserWindow } from "electron";
import { LocalNoteSource } from "./local-source.js";
import { ServerNoteSource } from "./server-source.js";
import type {
  DesktopLocalNote,
  DesktopLocalNoteContent,
  ServerNoteContent,
  ServerNoteIdentity,
} from "../shared/contracts.js";

export interface NoteSource {
  readonly kind: "server" | "local";
  list(): Promise<DesktopLocalNote[] | ServerNoteIdentity[]>;
  read(identity: string | ServerNoteIdentity): Promise<DesktopLocalNoteContent | ServerNoteContent>;
  write(
    identity: string | ServerNoteIdentity,
    content: string,
  ): Promise<DesktopLocalNoteContent | ServerNoteContent>;
}

export interface NoteSources {
  local: LocalNoteSource;
  server: ServerNoteSource;
}

export function createNoteSources(getWindow: () => BrowserWindow | null): NoteSources {
  return {
    local: new LocalNoteSource(getWindow),
    server: new ServerNoteSource(),
  };
}
