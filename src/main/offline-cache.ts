import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app } from "electron";

const MAX_CACHE_BYTES = 100 * 1024 * 1024;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 500;
const CACHE_DIRECTORY = "public-bundles-v1";

interface CacheMetadata {
  etag: string;
  contentType: string;
  status: number;
  storedAt: number;
}

interface CachedEntry {
  metadata: CacheMetadata;
  body: Uint8Array;
}

type UpstreamRequest = (request: Request, target: URL) => Promise<Response>;

function responseBody(body: Uint8Array): ArrayBuffer {
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
}

function cacheDirectory(): string {
  return join(app.getPath("userData"), CACHE_DIRECTORY);
}

function cacheKey(request: Request): string {
  const url = new URL(request.url);
  return createHash("sha256").update(`${url.pathname}${url.search}`).digest("hex");
}

async function loadEntry(key: string): Promise<CachedEntry | null> {
  try {
    const root = cacheDirectory();
    const bodyInfo = await stat(join(root, `${key}.body`));
    const metadataInfo = await stat(join(root, `${key}.json`));
    if (bodyInfo.size > MAX_ENTRY_BYTES || metadataInfo.size > 4096) return null;
    const [metadataBytes, body] = await Promise.all([
      readFile(join(root, `${key}.json`)),
      readFile(join(root, `${key}.body`)),
    ]);
    const metadata = JSON.parse(metadataBytes.toString("utf8")) as CacheMetadata;
    if (
      typeof metadata.etag !== "string"
      || typeof metadata.contentType !== "string"
      || metadata.status !== 200
      || body.byteLength > MAX_ENTRY_BYTES
    ) return null;
    return { metadata, body };
  } catch {
    return null;
  }
}

async function trimCache(): Promise<void> {
  const root = cacheDirectory();
  const files = await readdir(root).catch(() => []);
  const bodies: Array<{ path: string; size: number; modified: number }> = [];
  for (const name of files.filter((entry) => entry.endsWith(".body"))) {
    const path = join(root, name);
    try {
      const info = await stat(path);
      bodies.push({ path, size: info.size, modified: info.mtimeMs });
    } catch {
      // A concurrent cache update removed this entry.
    }
  }
  const metadataFiles = files.filter((entry) => entry.endsWith(".json"));
  let total = bodies.reduce((sum, entry) => sum + entry.size, 0);
  for (const name of metadataFiles) {
    try {
      total += (await stat(join(root, name))).size;
    } catch {
      // Ignore an entry removed concurrently.
    }
  }
  const removeCount = Math.max(0, bodies.length - MAX_CACHE_ENTRIES);
  let removed = 0;
  for (const entry of bodies.sort((left, right) => left.modified - right.modified)) {
    if (total <= MAX_CACHE_BYTES && removed >= removeCount) break;
    const key = entry.path.slice(0, -".body".length);
    const metadataSize = await stat(`${key}.json`).then((info) => info.size).catch(() => 0);
    await Promise.all([
      rm(entry.path, { force: true }),
      rm(`${key}.json`, { force: true }),
    ]);
    total -= entry.size + metadataSize;
    removed += 1;
  }
}

async function saveEntry(key: string, metadata: CacheMetadata, body: Uint8Array): Promise<void> {
  if (body.byteLength > MAX_ENTRY_BYTES) return;
  const root = cacheDirectory();
  await mkdir(root, { recursive: true });
  const nonce = `${process.pid}-${Date.now()}`;
  const bodyTmp = join(root, `${key}.${nonce}.body.tmp`);
  const metadataTmp = join(root, `${key}.${nonce}.json.tmp`);
  const bodyPath = join(root, `${key}.body`);
  const metadataPath = join(root, `${key}.json`);
  try {
    await writeFile(bodyTmp, body, { flag: "wx" });
    await writeFile(metadataTmp, JSON.stringify(metadata), { flag: "wx" });
    await rename(bodyTmp, bodyPath);
    await rename(metadataTmp, metadataPath);
    await trimCache();
  } finally {
    await Promise.all([
      rm(bodyTmp, { force: true }),
      rm(metadataTmp, { force: true }),
    ]);
  }
}

function isPublicBundleRequest(request: Request): boolean {
  const url = new URL(request.url);
  return request.method === "GET"
    && !request.headers.has("authorization")
    && !request.headers.has("cookie")
    && /^\/api\/v1\/(?:bundles|chapter-bundles)\/[^/]+$/.test(url.pathname);
}

async function readBoundedBody(response: Response): Promise<Uint8Array | null> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_ENTRY_BYTES) return null;
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ENTRY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function offlineResponse(cached: CachedEntry): Response {
  return new Response(responseBody(cached.body), {
    status: cached.metadata.status,
    headers: {
      "Content-Type": cached.metadata.contentType,
      ETag: cached.metadata.etag,
      "X-NoteBooks-Offline": "true",
      "Cache-Control": "no-store",
    },
  });
}

function cacheErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "unknown";
  const code = error.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "unknown";
}

export async function proxyCachedBundle(
  request: Request,
  target: URL,
  fetchUpstream: UpstreamRequest,
): Promise<Response> {
  if (!isPublicBundleRequest(request)) return fetchUpstream(request, target);
  const key = cacheKey(request);
  const cached = await loadEntry(key);
  const hasClientCondition = request.headers.has("if-none-match");
  const headers = new Headers(request.headers);
  if (cached?.metadata.etag && !headers.has("if-none-match")) {
    headers.set("if-none-match", cached.metadata.etag);
  }
  const upstreamRequest = new Request(request, { headers });
  let response: Response;
  try {
    response = await fetchUpstream(upstreamRequest, target);
  } catch {
    if (cached) return offlineResponse(cached);
    throw new Error("Backend unavailable");
  }
  if (response.status === 304 && cached && !hasClientCondition) {
    const headers = new Headers(response.headers);
    headers.set("Content-Type", cached.metadata.contentType);
    headers.set("ETag", cached.metadata.etag);
    headers.set("X-NoteBooks-Cache", "revalidated");
    return new Response(responseBody(cached.body), { status: cached.metadata.status, headers });
  }
  if (response.status !== 200) return response;
  const cacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
  const etag = response.headers.get("etag");
  if (!etag || /\b(?:private|no-store)\b/.test(cacheControl)) return response;

  let body: Uint8Array | null;
  try {
    body = await readBoundedBody(response.clone());
  } catch {
    if (cached) return offlineResponse(cached);
    throw new Error("Backend bundle response was interrupted");
  }
  if (body) {
    try {
      await saveEntry(key, {
        etag,
        contentType: response.headers.get("content-type") ?? "application/json",
        status: response.status,
        storedAt: Date.now(),
      }, body);
    } catch (error) {
      console.warn("Bundle cache update failed; serving online response.", cacheErrorCode(error));
    }
  }
  return response;
}
