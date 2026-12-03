import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { protocol, type Session } from "electron";
import { proxyApiRequest } from "./api-proxy.js";

export const APP_ORIGIN = "app://notebooks";
const MAX_STATIC_BYTES = 64 * 1024 * 1024;
const MIME_TYPES: Record<string, string> = {
  ".avif": "image/avif",
  ".bcmap": "text/plain; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".eot": "application/vnd.ms-fontobject",
  ".gz": "application/gzip",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".pfb": "application/x-font-type1",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function decodePathname(pathname: string): string | null {
  let decoded = pathname;
  for (let count = 0; count < 4; count += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return null;
    }
  }
  if (/%[0-9a-f]{2}/i.test(decoded) || decoded.includes("\0") || decoded.includes("\\")) return null;
  return decoded;
}

function isWithinRoot(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const matcher = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of html.matchAll(matcher)) {
    if (/\bsrc\s*=/.test(match[1] ?? "")) continue;
    hashes.push(`'sha256-${createHash("sha256").update(match[2] ?? "").digest("base64")}'`);
  }
  return hashes;
}

function contentSecurityPolicy(html: string): string {
  const hashes = inlineScriptHashes(html);
  const scriptSources = ["'self'", "blob:", ...hashes].join(" ");
  return [
    "default-src 'self'",
    `script-src ${scriptSources}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self' app://notebooks",
    "media-src 'self'",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

async function findStaticFile(root: string, pathname: string): Promise<string | null> {
  const decoded = decodePathname(pathname);
  if (decoded === null || !decoded.startsWith("/") || decoded.split("/").some((part) => part === "..")) {
    return null;
  }
  const cleanPath = decoded === "/" ? "index.html" : decoded.replace(/^\/+|\/+$/g, "");
  const candidates = [cleanPath];
  if (!extname(cleanPath)) {
    candidates.push(`${cleanPath}.html`, `${cleanPath}/index.html`);
  } else if (cleanPath.endsWith("/")) {
    candidates.push(`${cleanPath}index.html`);
  }
  for (const candidate of candidates) {
    const file = resolve(root, candidate);
    if (!isWithinRoot(root, file)) continue;
    try {
      const canonical = await realpath(file);
      if (!isWithinRoot(root, canonical) || !(await stat(canonical)).isFile()) continue;
      return canonical;
    } catch {
      // Try the next static-export form.
    }
  }
  return null;
}

export function registerAppProtocolScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

export function registerAppProtocol(session: Session, rendererRoot: string): void {
  const resolvedRoot = resolve(rendererRoot);
  void session.protocol.handle("app", async (request) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad request", { status: 400 });
    }
    if (url.hostname !== "notebooks" || url.username || url.password || url.port) {
      return new Response("Unknown app host", { status: 404 });
    }
    if (request.method !== "GET" && request.method !== "HEAD" && !url.pathname.startsWith("/api/v1/")) {
      return new Response("Method not allowed", { status: 405 });
    }
    if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
      return proxyApiRequest(request);
    }
    const file = await findStaticFile(resolvedRoot, url.pathname);
    if (!file) return new Response("Not found", { status: 404 });
    try {
      const metadata = await stat(file);
      if (metadata.size > MAX_STATIC_BYTES) return new Response("Static file too large", { status: 413 });
      const body = await readFile(file);
      const headers = new Headers({
        "Content-Length": String(body.byteLength),
        "Content-Type": MIME_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      if (extname(file).toLowerCase() === ".html") {
        headers.set("Content-Security-Policy", contentSecurityPolicy(body.toString("utf8")));
      }
      return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
    } catch {
      return new Response("Unable to read static asset", { status: 500 });
    }
  });
}

export { contentSecurityPolicy, decodePathname, findStaticFile };
