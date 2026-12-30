import { connect } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { type CdpEndpoint, hostAllowed, openCdpEndpoint, pathToken, tokenMatches } from "../src/cdp-endpoint.js";
import type { CdpMessage, MuxClient } from "../src/cdp-mux.js";

/** A multiplexer that answers every message with its own method, on a session per client. */
function fakeMux(loaded: readonly string[] = []) {
  let n = 0;
  const detached: string[] = [];
  return {
    detached,
    attach: async (deliver: (m: CdpMessage) => void): Promise<MuxClient> => {
      const sessionId = `S${++n}`;
      return {
        sessionId,
        send: (m) => deliver({ id: m.id, result: { echo: m.method, session: sessionId } }),
        detach: async () => {
          detached.push(sessionId);
        },
        counts: () => ({ in: 0, out: 0, domains: {}, named: {}, refused: 0 }),
        extensionIds: () => (sessionId === "S1" ? [...loaded] : []),
      };
    },
    version: async () => ({ product: "Chrome/159", protocolVersion: "1.3", userAgent: "UA", jsVersion: "1" }),
  };
}

interface Reply {
  status: number;
  body: string;
}

/** A raw HTTP request with exactly these headers (no Host unless given). */
function raw(port: number, path: string, headers: Record<string, string>, upgrade = false): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      const lines = [`GET ${path} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      if (upgrade)
        lines.push(
          "connection: Upgrade",
          "upgrade: websocket",
          "sec-websocket-version: 13",
          "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
        );
      else lines.push("connection: close");
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (d) => {
      data += d.toString();
      if (upgrade && data.includes("\r\n\r\n")) socket.destroy();
    });
    socket.on("close", () => resolve({ status: Number(data.split(" ")[1]), body: data.split("\r\n\r\n")[1] ?? "" }));
    socket.on("error", reject);
  });
}

function wsOpen(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws refused"));
  });
}

function wsCall(ws: WebSocket, message: CdpMessage): Promise<CdpMessage> {
  return new Promise((resolve) => {
    ws.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), { once: true });
    ws.send(JSON.stringify(message));
  });
}

let endpoint: CdpEndpoint | undefined;
afterEach(async () => {
  await endpoint?.close();
  endpoint = undefined;
});

describe("cdp-endpoint checks", () => {
  it("admits an extension socket only for an extension loaded by the connected program", async () => {
    const extension = "a".repeat(32);
    endpoint = await openCdpEndpoint(fakeMux([extension]));
    const url = new URL(endpoint.ws);
    const request = (id: string) =>
      raw(
        endpoint!.port,
        url.pathname,
        {
          host: url.host,
          origin: `chrome-extension://${id}`,
        },
        true,
      );
    expect((await request(extension)).status).toBe(403);
    const program = await wsOpen(endpoint.ws);
    try {
      expect((await request("b".repeat(32))).status).toBe(403);
      expect((await request(extension)).status).toBe(101);
      expect((await wsCall(program, { id: 1, method: "Browser.getVersion" })).result?.session).toBe("S1");
    } finally {
      program.close();
    }
  });

  it("lets Host be 127.0.0.1 or localhost with its own port only", () => {
    expect(hostAllowed("127.0.0.1:4000", 4000)).toBe(true);
    expect(hostAllowed("LOCALHOST:4000", 4000)).toBe(true);
    for (const h of [
      "evil.example:4000",
      "127.0.0.1:4001",
      "127.0.0.1",
      "localhost",
      "[::1]:4000",
      "127.0.0.2:4000",
      "",
      undefined,
    ])
      expect(hostAllowed(h, 4000)).toBe(false);
  });

  it("reads the token from the endpoint's two paths only", () => {
    expect(pathToken("/devtools/browser/abc_-1", "ws")).toBe("abc_-1");
    expect(pathToken("/abc/json/version", "http")).toBe("abc");
    expect(pathToken("/abc/json/version/", "http")).toBe("abc");
    for (const p of [
      "/json/version",
      "/devtools/browser/",
      "/devtools/page/abc",
      "/abc/json/list",
      "/a/b/json/version",
    ])
      expect(pathToken(p, p.startsWith("/devtools") ? "ws" : "http")).toBeUndefined();
  });

  it("compares tokens of any length without throwing", async () => {
    const { createHash } = await import("node:crypto");
    const d = createHash("sha256").update("right").digest();
    expect(tokenMatches(d, "right")).toBe(true);
    expect(tokenMatches(d, "")).toBe(false);
    expect(tokenMatches(d, "x".repeat(4096))).toBe(false);
  });
});

describe("cdp-endpoint server", () => {
  it("listens on 127.0.0.1 only", async () => {
    endpoint = await openCdpEndpoint(fakeMux());
    const v6 = await new Promise<string>((resolve) => {
      const s = connect(endpoint!.port, "::1");
      s.on("connect", () => {
        s.destroy();
        resolve("connected");
      });
      s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    });
    expect(v6).not.toBe("connected");
  });

  it("serves /json/version under the token, with a WebSocket address that points back to it", async () => {
    const mux = fakeMux();
    endpoint = await openCdpEndpoint(mux);
    const host = `127.0.0.1:${endpoint.port}`;
    const token = new URL(endpoint.http).pathname.slice(1);
    for (const path of [`/${token}/json/version`, `/${token}/json/version/`]) {
      const r = await raw(endpoint.port, path, { host });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body).webSocketDebuggerUrl).toBe(endpoint.ws);
    }
    for (const path of ["/json/version", "/json/list", `/${token}/json/list`, `/${token}`, "/"])
      expect((await raw(endpoint.port, path, { host })).status).toBe(404);
  });

  it("refuses a wrong Host, any Origin and a wrong token, for HTTP and WebSocket alike, and counts each", async () => {
    endpoint = await openCdpEndpoint(fakeMux());
    const port = endpoint.port;
    const token = new URL(endpoint.http).pathname.slice(1);
    const good = { host: `127.0.0.1:${port}` };
    const wsPath = `/devtools/browser/${token}`;
    const httpPath = `/${token}/json/version`;
    for (const upgrade of [false, true]) {
      const path = upgrade ? wsPath : httpPath;
      expect((await raw(port, path, { host: `rebound.example:${port}` }, upgrade)).status).toBe(403);
      expect((await raw(port, path, { host: `127.0.0.1:${port + 1}` }, upgrade)).status).toBe(403);
      // No Host at all: for plain HTTP Node's own parser answers 400 first (requireHostHeader);
      // an upgrade reaches the endpoint, which refuses it.
      expect((await raw(port, path, {}, upgrade)).status).toBe(upgrade ? 403 : 400);
      for (const origin of ["https://example.com", "null", `http://127.0.0.1:${port}`, "chrome-extension://abc"])
        expect((await raw(port, path, { ...good, origin }, upgrade)).status).toBe(403);
      // The token's last base64url character holds 4 bits: a fixed last letter would match it 1 time in 16.
      const last = token.endsWith("A") ? "B" : "A";
      const wrong = upgrade ? `/devtools/browser/${token.slice(0, -1)}${last}` : `/${token}x/json/version`;
      expect((await raw(port, wrong, good, upgrade)).status).toBe(404);
    }
    expect(endpoint.refused).toEqual({ host: 5, origin: 8, token: 2, busy: 0 });
  });

  it("lets one program in at a time: a second gets 409 and the first keeps working", async () => {
    const mux = fakeMux();
    endpoint = await openCdpEndpoint(mux);
    const first = await wsOpen(endpoint.ws);
    expect(await wsCall(first, { id: 1, method: "Browser.getVersion" })).toEqual({
      id: 1,
      result: { echo: "Browser.getVersion", session: "S1" },
    });
    const token = new URL(endpoint.ws).pathname.split("/").at(-1)!;
    expect(
      (await raw(endpoint.port, `/devtools/browser/${token}`, { host: `localhost:${endpoint.port}` }, true)).status,
    ).toBe(409);
    expect(endpoint.refused.busy).toBe(1);
    expect(await wsCall(first, { id: 2, method: "Target.getTargets" })).toMatchObject({
      id: 2,
      result: { session: "S1" },
    });
    first.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(mux.detached).toEqual(["S1"]);
    // A program that left can come back.
    const again = await wsOpen(endpoint.ws);
    expect(await wsCall(again, { id: 1, method: "Browser.getVersion" })).toMatchObject({ result: { session: "S2" } });
    again.close();
  });

  it("never shows the token in what it exposes besides its two addresses", async () => {
    endpoint = await openCdpEndpoint(fakeMux());
    const token = new URL(endpoint.http).pathname.slice(1);
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(JSON.stringify(endpoint)).not.toContain(token);
    expect(inspect(endpoint, { depth: 5, showHidden: false })).not.toContain(token);
    expect(JSON.stringify(endpoint.refused)).not.toContain(token);
    expect(endpoint.tokenId).toMatch(/^[0-9a-f]{8}$/);
    expect(token).not.toContain(endpoint.tokenId);
  });

  it("closes the program's connection and detaches its session when the endpoint closes", async () => {
    const mux = fakeMux();
    endpoint = await openCdpEndpoint(mux);
    const ws = await wsOpen(endpoint.ws);
    const closed = new Promise((r) => ws.addEventListener("close", r));
    await wsCall(ws, { id: 1, method: "Browser.getVersion" });
    await endpoint.close();
    endpoint = undefined;
    await closed;
    expect(mux.detached).toEqual(["S1"]);
  });
});
