import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronState = vi.hoisted(() => ({
  userDataPath: "",
  dialogResult: { canceled: false, filePaths: [] as string[] },
  protocolHandler: null as null | ((request: Request) => Promise<Response>),
  registeredSchemes: [] as unknown[],
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  openPath: vi.fn(async (_path: string) => ""),
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => electronState.userDataPath) },
  dialog: {
    showOpenDialog: vi.fn(async () => electronState.dialogResult),
  },
  shell: { openPath: electronState.openPath },
  protocol: {
    registerSchemesAsPrivileged: vi.fn((schemes: unknown[]) => {
      electronState.registeredSchemes = schemes;
    }),
  },
  ipcMain: {
    removeHandler: vi.fn((channel: string) => electronState.ipcHandlers.delete(channel)),
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      electronState.ipcHandlers.set(channel, handler);
    }),
  },
}));

const fixtureRoot = resolve(process.cwd(), "test", ".runtime-fixtures");
const backendBase = "https://api.example.test/api/v1/";

function requestAt(
  url: string,
  init: RequestInit = {},
): Request {
  const request = new Request("https://request.invalid/", init);
  Object.defineProperty(request, "url", { value: url });
  return request;
}

async function loadModules() {
  vi.resetModules();
  vi.stubEnv("NOTEBOOKS_BACKEND_API_BASE_URL", backendBase);
  return {
    protocol: await import("../src/main/protocol.js"),
    api: await import("../src/main/api-proxy.js"),
    local: await import("../src/main/local-source.js"),
    server: await import("../src/main/server-source.js"),
    ipc: await import("../src/main/ipc.js"),
  };
}

async function prepareUserData() {
  electronState.userDataPath = join(fixtureRoot, "user-data");
  await mkdir(electronState.userDataPath, { recursive: true });
}

beforeEach(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
  await mkdir(fixtureRoot, { recursive: true });
  await prepareUserData();
  electronState.dialogResult = { canceled: false, filePaths: [] };
  electronState.protocolHandler = null;
  electronState.registeredSchemes = [];
  electronState.ipcHandlers.clear();
  electronState.openPath.mockReset().mockResolvedValue("");
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(fixtureRoot, { recursive: true, force: true });
});

describe("app protocol", () => {
  it("serves static route candidates with hashed inline scripts and a restrictive CSP", async () => {
    const { protocol } = await loadModules();
    const rendererRoot = join(fixtureRoot, "renderer");
    await mkdir(rendererRoot, { recursive: true });
    const inline = "window.booted = true;";
    await writeFile(
      join(rendererRoot, "read.html"),
      `<html><script>${inline}</script><script src="/static.js"></script></html>`,
    );
    const session = {
      protocol: {
        handle: vi.fn((_scheme: string, handler: (request: Request) => Promise<Response>) => {
          electronState.protocolHandler = handler;
        }),
      },
    };

    protocol.registerAppProtocolScheme();
    expect(electronState.registeredSchemes).toEqual([
      { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
    ]);
    protocol.registerAppProtocol(session as never, rendererRoot);

    const response = await electronState.protocolHandler!(requestAt("app://notebooks/read"));
    const body = await response.text();
    const csp = response.headers.get("content-security-policy") ?? "";
    const digest = createHash("sha256").update(inline).digest("base64");
    expect(response.status).toBe(200);
    expect(body).toContain(inline);
    expect(csp).toContain(`'sha256-${digest}'`);
    expect(csp).not.toContain("unsafe-eval");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("rejects single- and multi-encoded traversal and enforces exact host and method controls", async () => {
    const { protocol } = await loadModules();
    const rendererRoot = join(fixtureRoot, "renderer");
    await mkdir(rendererRoot, { recursive: true });
    const session = {
      protocol: {
        handle: vi.fn((_scheme: string, handler: (request: Request) => Promise<Response>) => {
          electronState.protocolHandler = handler;
        }),
      },
    };
    protocol.registerAppProtocol(session as never, rendererRoot);

    for (const path of ["/%2e%2e/secret", "/%252e%252e/secret", "/%25252e%25252e/secret"]) {
      expect(await protocol.findStaticFile(rendererRoot, path)).toBeNull();
      expect((await electronState.protocolHandler!(requestAt(`app://notebooks${path}`))).status).toBe(404);
    }
    expect((await electronState.protocolHandler!(requestAt("app://notebooks.evil/"))).status).toBe(404);
    expect((await electronState.protocolHandler!(requestAt("app://user@notebooks/"))).status).toBe(404);
    expect((await electronState.protocolHandler!(requestAt("app://notebooks:8443/"))).status).toBe(404);
    expect((await electronState.protocolHandler!(requestAt("app://notebooks/read", { method: "POST" }))).status).toBe(405);
    expect(protocol.decodePathname("/%25252e%25252e/secret")).toBe("/../secret");
  });

  it("preserves app origin when forwarding same-origin API requests", async () => {
    const { protocol } = await loadModules();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    const session = {
      protocol: {
        handle: vi.fn((_scheme: string, handler: (request: Request) => Promise<Response>) => {
          electronState.protocolHandler = handler;
        }),
      },
    };
    protocol.registerAppProtocol(session as never, fixtureRoot);

    const response = await electronState.protocolHandler!(
      requestAt("app://notebooks/api/v1/public-indexes/repositories"),
    );
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [target, init] = fetchMock.mock.calls[0]!;
    expect(String(target)).toBe(`${backendBase}public-indexes/repositories`);
    expect(new Headers(init?.headers).get("origin")).toBe("app://notebooks");
  });
});

describe("API proxy", () => {
  it("allows only the fixed API destination and forwards bounded, approved request data", async () => {
    const { api } = await loadModules();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    const response = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/notes?limit=1", {
      method: "POST",
      headers: {
        authorization: "Bearer local-test-token",
        "content-type": "application/json",
        "x-client-id": "desktop",
        cookie: "must-not-forward",
        "x-ignored": "must-not-forward",
      },
      body: JSON.stringify({ note: "fixture" }),
    }));

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [target, init] = fetchMock.mock.calls[0]!;
    expect(String(target)).toBe(`${backendBase}notes?limit=1`);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(init?.credentials).toBe("omit");
    const headers = new Headers(init?.headers);
    expect(headers.get("origin")).toBe("app://notebooks");
    expect(headers.get("authorization")).toBe("Bearer local-test-token");
    expect(headers.get("x-client-id")).toBe("desktop");
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("x-ignored")).toBe(false);
  });

  it("returns explicit errors for invalid targets, unsupported methods, oversized bodies, and redirects", async () => {
    const { api } = await loadModules();
    const fetchMock = vi.mocked(fetch);

    const traversal = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/%252e%252e/private"));
    expect(traversal.status).toBe(400);
    expect(await traversal.json()).toEqual({ error: "Backend API request failed." });

    const wrongHost = await api.proxyApiRequest(requestAt("app://notebooks.evil/api/v1/notes"));
    expect(wrongHost.status).toBe(400);
    const wrongScheme = await api.proxyApiRequest(requestAt("https://api.example.test/api/v1/notes"));
    expect(wrongScheme.status).toBe(400);
    const oversizedPath = await api.proxyApiRequest(
      requestAt(`app://notebooks/api/v1/${"a".repeat(4097)}`),
    );
    expect(oversizedPath.status).toBe(400);

    const method = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/notes", { method: "OPTIONS" }));
    expect(method.status).toBe(405);

    const oversized = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/notes", {
      method: "POST",
      body: "x".repeat(5 * 1024 * 1024 + 1),
    }));
    expect(oversized.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockRejectedValueOnce(new TypeError("redirect rejected by transport"));
    const redirected = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/notes"));
    expect(redirected.status).toBe(502);
    expect(await redirected.text()).not.toContain("redirect rejected");
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
});

describe("public bundle cache", () => {
  it("stores ETags, revalidates 304 responses, and restores the cached body", async () => {
    const { api } = await loadModules();
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response("bundle-v1", {
        status: 200,
        headers: { "content-type": "application/json", etag: '"bundle-1"', "cache-control": "public" },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"bundle-1"' } }));

    const first = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/bundles/chapter-1"));
    expect(await first.text()).toBe("bundle-v1");
    const second = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/bundles/chapter-1"));
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("bundle-v1");
    expect(second.headers.get("x-notebooks-cache")).toBe("revalidated");
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("if-none-match")).toBe('"bundle-1"');
  });

  it("serves cached content only after a thrown network failure, never for upstream HTTP errors", async () => {
    const { api } = await loadModules();
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response("cached-bundle", {
        status: 200,
        headers: { "content-type": "application/json", etag: '"offline-1"' },
      }))
      .mockRejectedValueOnce(new TypeError("simulated network failure"))
      .mockResolvedValueOnce(new Response("upstream unavailable", { status: 503 }));

    await api.proxyApiRequest(requestAt("app://notebooks/api/v1/chapter-bundles/chapter-2"));
    const offline = await api.proxyApiRequest(requestAt("app://notebooks/api/v1/chapter-bundles/chapter-2"));
    expect(offline.status).toBe(200);
    expect(await offline.text()).toBe("cached-bundle");
    expect(offline.headers.get("x-notebooks-offline")).toBe("true");

    const unavailable = await api.proxyApiRequest(
      requestAt("app://notebooks/api/v1/chapter-bundles/chapter-2"),
    );
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).toBe("upstream unavailable");
  });

  it("caches only unauthenticated public bundle GETs", async () => {
    const { api } = await loadModules();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response("not-cached", {
      status: 200,
      headers: { etag: '"private"' },
    }));

    await api.proxyApiRequest(requestAt("app://notebooks/api/v1/bundles/private", {
      headers: { authorization: "Bearer local-test-token" },
    }));
    await api.proxyApiRequest(requestAt("app://notebooks/api/v1/bundles/cookie", {
      headers: { cookie: "session=local-test-cookie" },
    }));
    await api.proxyApiRequest(requestAt("app://notebooks/api/v1/bundles/post", {
      method: "POST",
      body: "note",
    }));
    await api.proxyApiRequest(requestAt("app://notebooks/api/v1/notes/not-bundle"));

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.every(([, init]) =>
      !new Headers(init?.headers).has("if-none-match"))).toBe(true);
    const cacheDirectory = join(electronState.userDataPath, "public-bundles-v1");
    await expect(readFile(cacheDirectory)).rejects.toThrow();
    await expect(lstat(cacheDirectory)).rejects.toThrow();
  });
});

describe("local note source", () => {
  async function selectRoot(root: string) {
    const { local } = await loadModules();
    electronState.dialogResult = { canceled: false, filePaths: [root] };
    const source = new local.LocalNoteSource(() => null);
    await source.chooseRoot();
    return source;
  }

  it("selects a local root and lists, reads, snapshots, writes, and restores notes on-device", async () => {
    const root = join(fixtureRoot, "notes");
    await mkdir(join(root, "sub"), { recursive: true });
    await writeFile(join(root, "sub", "lesson.mdx"), "original");
    const source = await selectRoot(root);
    const notes = await source.list();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.path).toBe("sub/lesson.mdx");
    expect(await source.read(notes[0]!.id)).toMatchObject({ content: "original", path: "sub/lesson.mdx" });

    await source.write(notes[0]!.id, "updated");
    const snapshots = await source.listSnapshots(notes[0]!.id);
    expect(snapshots).toHaveLength(1);
    const restored = await source.restoreSnapshot(snapshots[0]!.id);
    expect(restored.content).toBe("original");
    expect(await readFile(join(root, "sub", "lesson.mdx"), "utf8")).toBe("original");
    expect(electronState.ipcHandlers.size).toBe(0);
    source.dispose();
  });

  it("keeps local content off the API and excludes symlinks/out-of-root PDF selections", async () => {
    const root = join(fixtureRoot, "notes");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "lesson.md"), "private local body");
    await writeFile(join(root, "book.pdf"), "%PDF fixture");
    const outsidePdf = join(fixtureRoot, "outside.pdf");
    await writeFile(outsidePdf, "%PDF outside");
    await symlink(outsidePdf, join(root, "linked.pdf"));

    const source = await selectRoot(root);
    const notes = await source.list();
    expect(await source.read(notes[0]!.id)).toMatchObject({ content: "private local body" });
    expect((await source.listPdfs()).map((entry) => entry.path)).toEqual(["book.pdf"]);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    await expect(source.openPdf((await source.listPdfs())[0]!.id)).resolves.toBeUndefined();
    expect(electronState.openPath).toHaveBeenCalledWith(join(root, "book.pdf"));

    electronState.dialogResult = { canceled: false, filePaths: [outsidePdf] };
    await expect(source.choosePdf()).rejects.toThrow("inside the selected local notes folder");
    expect(electronState.openPath).toHaveBeenCalledTimes(1);
    source.dispose();
  });

  it("rejects local IDs that resolve through symlinks", async () => {
    const root = join(fixtureRoot, "notes");
    await mkdir(root, { recursive: true });
    const outside = join(fixtureRoot, "outside.md");
    await writeFile(outside, "outside");
    await symlink(outside, join(root, "escape.md"));
    const source = await selectRoot(root);
    expect(await source.list()).toEqual([]);
    await expect(source.read("a".repeat(64))).rejects.toThrow("not found");
    source.dispose();
  });

  it("notifies about observed local note changes", async () => {
    const root = join(fixtureRoot, "notes");
    await mkdir(root, { recursive: true });
    const source = await selectRoot(root);
    const change = new Promise<{ path: string; kind: string }>((resolveChange, reject) => {
      const timeout = setTimeout(() => reject(new Error("No local file change notification received")), 2500);
      source.onChange = (value) => {
        if (value.path === "observed.md") {
          clearTimeout(timeout);
          resolveChange(value);
        }
      };
      setTimeout(() => {
        void writeFile(join(root, "observed.md"), "fixture");
      }, 100);
    });
    await expect(change).resolves.toMatchObject({ path: "observed.md", kind: "unknown" });
    source.dispose();
  });
});

describe("local note IPC sender validation", () => {
  it("accepts the trusted app://notebooks main frame", async () => {
    const { ipc } = await loadModules();
    const notes = [{ id: "a".repeat(64), path: "lesson.md", title: "lesson" }];
    const localSource = {
      onChange: null,
      list: vi.fn(async () => notes),
    };
    ipc.registerLocalNoteIpc(localSource as never, () => null);

    const mainFrame = { url: "app://notebooks/" };
    const event = {
      senderFrame: mainFrame,
      sender: { mainFrame },
    };
    const handler = electronState.ipcHandlers.get("local-notes:list");
    await expect(handler!(event)).resolves.toEqual(notes);
  });
});

describe("server note source", () => {
  it("uses pinned public index shapes, validates content digests, and rejects writes/history", async () => {
    const { server } = await loadModules();
    const content = "# Public note\n";
    const digest = createHash("sha256").update(content).digest("hex");
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/repositories")) {
        return Response.json({
          schemaVersion: 1,
          entries: { repo: { owner: "fsr", repoName: "science", classOrStream: "science" } },
        });
      }
      if (url.pathname.endsWith("/tree")) {
        return Response.json({
          schemaVersion: 1,
          entries: { note: { repository: "fsr/science", filePath: "NOTES/lesson.md" } },
        });
      }
      if (url.pathname.endsWith("/public-content")) {
        return new Response(content, {
          status: 200,
          headers: {
            "content-type": "text/markdown",
            "x-repository-branch": "main",
            "x-file-sha": "a".repeat(40),
            "x-content-sha256": digest,
          },
        });
      }
      return new Response("unexpected test URL", { status: 404 });
    });

    const source = new server.ServerNoteSource();
    const notes = await source.list();
    expect(notes).toContainEqual({ owner: "fsr", repo: "science", path: "NOTES/lesson.md" });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock.mock.calls.every(([, init]) =>
      new Headers(init?.headers).get("origin") === "app://notebooks")).toBe(true);

    const read = await source.read(notes[0]!);
    expect(read).toMatchObject({ content, contentSha256: digest, fileSha: "a".repeat(40) });
    await expect(source.write(notes[0]!, "local body")).rejects.toThrow("read-only");
    await expect(source.history(notes[0]!)).rejects.toThrow("unsupported");
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it("rejects server content when the supplied digest does not match", async () => {
    const { server } = await loadModules();
    vi.mocked(fetch).mockResolvedValue(new Response("changed", {
      status: 200,
      headers: {
        "x-repository-branch": "main",
        "x-file-sha": "b".repeat(40),
        "x-content-sha256": "0".repeat(64),
      },
    }));
    const source = new server.ServerNoteSource();
    await expect(source.read({ owner: "fsr", repo: "science", path: "NOTES/lesson.md" }))
      .rejects.toThrow("metadata failed validation");
  });
});
