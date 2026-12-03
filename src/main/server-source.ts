import { createHash } from "node:crypto";
import { getBackendApiBase } from "./api-proxy.js";
import type { NoteSource } from "./note-source.js";
import type {
  DesktopNoteSnapshot,
  ServerNoteContent,
  ServerNoteIdentity,
} from "../shared/contracts.js";

const GROUPS = ["commerce", "developer", "humanities", "lowersecondary", "science"] as const;
const NOTE_EXTENSION = /\.(?:md|markdown|mdx)$/i;

interface PublicIndex<T> {
  schemaVersion: number;
  entries: Record<string, T>;
}

interface PublicRepository {
  owner: string;
  repoName: string;
  classOrStream: string;
}

interface PublicFile {
  repository: string;
  filePath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIndex<T>(value: unknown): PublicIndex<T> {
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.entries)) {
    throw new Error("Backend returned an invalid public index.");
  }
  return value as unknown as PublicIndex<T>;
}

function safeIdentity(value: unknown): value is ServerNoteIdentity {
  if (!isRecord(value)) return false;
  return typeof value.owner === "string"
    && /^[\w.-]{1,100}$/.test(value.owner)
    && typeof value.repo === "string"
    && /^[\w.-]{1,100}$/.test(value.repo)
    && typeof value.path === "string"
    && value.path.length <= 2048
    && !value.path.startsWith("/")
    && !value.path.includes("\\")
    && !value.path.includes("\0")
    && NOTE_EXTENSION.test(value.path)
    && value.path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

async function fetchJson(url: URL): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Origin: "app://notebooks", Accept: "application/json" },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Backend public index request failed (${response.status}).`);
  return response.json() as Promise<unknown>;
}

export class ServerNoteSource implements NoteSource {
  readonly kind = "server" as const;

  async list(): Promise<ServerNoteIdentity[]> {
    const base = getBackendApiBase();
    const repositoryIndex = parseIndex<PublicRepository>(
      await fetchJson(new URL("public-indexes/repositories", base)),
    );
    const repositories = Object.values(repositoryIndex.entries);
    if (repositories.some((item) => !isRecord(item)
      || typeof item.owner !== "string"
      || typeof item.repoName !== "string"
      || typeof item.classOrStream !== "string")) {
      throw new Error("Backend repository index contains invalid metadata.");
    }
    const repositoryNames = new Set(
      repositories.map((repository) => `${repository.owner}/${repository.repoName}`),
    );

    const treeIndexes = await Promise.all(GROUPS.map(async (group) => parseIndex<PublicFile>(
      await fetchJson(new URL(`public-indexes/${group}/tree`, base)),
    )));
    const identities = new Map<string, ServerNoteIdentity>();
    for (const tree of treeIndexes) {
      for (const file of Object.values(tree.entries)) {
        if (!isRecord(file) || typeof file.repository !== "string" || typeof file.filePath !== "string") {
          throw new Error("Backend file tree contains invalid metadata.");
        }
        if (!NOTE_EXTENSION.test(file.filePath)) continue;
        const [owner, repo] = file.repository.split("/");
        if (!owner || !repo || !repositoryNames.has(`${owner}/${repo}`)) continue;
        const identity = { owner, repo, path: file.filePath };
        if (safeIdentity(identity)) identities.set(`${owner}/${repo}/${file.filePath}`, identity);
      }
    }
    return [...identities.values()].sort((left, right) =>
      `${left.owner}/${left.repo}/${left.path}`.localeCompare(`${right.owner}/${right.repo}/${right.path}`));
  }

  async read(identity: string | ServerNoteIdentity): Promise<ServerNoteContent> {
    if (!safeIdentity(identity)) throw new Error("Invalid server note identity.");
    const url = new URL("public-content", getBackendApiBase());
    url.search = new URLSearchParams({
      owner: identity.owner,
      repo: identity.repo,
      path: identity.path,
    }).toString();
    const response = await fetch(url, {
      headers: { Origin: "app://notebooks", Accept: "text/plain, text/markdown, text/mdx" },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status !== 200) {
      throw new Error(`Backend public content request failed (${response.status}).`);
    }
    const content = await response.text();
    const branch = response.headers.get("x-repository-branch");
    const fileSha = response.headers.get("x-file-sha");
    const contentSha256 = response.headers.get("x-content-sha256");
    if (
      !branch
      || !/^[a-f0-9]{40}$/i.test(fileSha ?? "")
      || !/^[a-f0-9]{64}$/i.test(contentSha256 ?? "")
      || createHash("sha256").update(content, "utf8").digest("hex") !== contentSha256?.toLowerCase()
    ) {
      throw new Error("Backend public content metadata failed validation.");
    }
    return {
      ...identity,
      content,
      contentType: response.headers.get("content-type") ?? "text/plain; charset=utf-8",
      branch,
      fileSha: fileSha as string,
      contentSha256: contentSha256 as string,
    };
  }

  async write(_identity: string | ServerNoteIdentity, _content: string): Promise<never> {
    throw new Error("Server notes are public and read-only.");
  }

  async history(_identity: string | ServerNoteIdentity): Promise<DesktopNoteSnapshot[]> {
    throw new Error("Server note history is unsupported; server notes are read-only.");
  }
}
