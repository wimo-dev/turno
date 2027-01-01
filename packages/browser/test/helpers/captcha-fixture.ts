import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";

/** A PNG of the given size, each pixel from `f`, as the bytes a browser downloads. */
export function pngBytes(
  width: number,
  height: number,
  f: (x: number, y: number) => [number, number, number],
): Uint8Array {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(f(x, y), y * (width * 3 + 1) + 1 + x * 3);
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: number[]) => {
    let c = 0xffffffff;
    for (const x of bytes) c = (table[(c ^ x) & 255]! ^ (c >>> 8)) >>> 0;
    return (c ^ 0xffffffff) >>> 0;
  };
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const chunk = (type: string, data: number[]) => {
    const body = [...new TextEncoder().encode(type), ...data];
    return [...u32(data.length), ...body, ...u32(crc(body))];
  };
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    ...chunk("IDAT", [...deflateSync(raw)]),
    ...chunk("IEND", []),
  ]);
}

/**
 * A captcha fixture site for the tests: one local server, one host name, pages that carry each
 * widget's markup. It is not a widget emulator (the fixtures of the native core's plan are):
 * these pages are what the tests need to see a scan, an anchor or a guard fail, without a real
 * vendor and without a network.
 *
 * Every request is recorded. `outside(context)` routes any request to a host other than the
 * fixture's to a failure, so a test can ask a page that makes a third-party request and see it
 * refused: a test that reached a real site by accident fails instead of leaking.
 */

export interface CaptchaFixture {
  /** `http://<host>:<port>`, the base the pages are served under. */
  url: string;
  host: string;
  /** Pages by path, the HTML as served. */
  pages: Record<string, string>;
  /** Every request path, in order, with the host header. */
  requests: { host: string; path: string }[];
  close: () => Promise<void>;
  server: Server;
}

const PADDING = " ".repeat(500);

/** The page bodies the tests serve; every one is long enough to be read as a loaded page. */
export function captchaPages(): Record<string, string> {
  const page = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><title>${title}</title></head><body>${body}${PADDING}</body></html>`;
  return {
    "/": page("Fixture", "<h1>Fixture</h1>"),
    "/turnstile": page(
      "Sign in",
      '<form><div class="cf-turnstile" data-sitekey="0x4AAAAAAAfixture" data-callback="onCaptchaSuccess"></div></form>',
    ),
    "/recaptcha": page("Sign in", '<form><div class="g-recaptcha" data-sitekey="6Lc-fixture"></div></form>'),
    "/hcaptcha": page(
      "Sign in",
      '<form><div class="h-captcha" data-sitekey="10000000-ffff-ffff-ffff-000000000001"></div></form>',
    ),
    "/friendly": page("Sign in", '<form><div class="frc-captcha" data-sitekey="FCM-fixture"></div></form>'),
    "/geetest": page(
      "Sign in",
      '<script src="https://static.geetest.com/v4/gt4.js"></script><div class="geetest_btn_click"></div>',
    ),
    "/datadome": page(
      "Access",
      '<iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x" title="DataDome CAPTCHA"></iframe>',
    ),
    "/perimeterx": page("Access denied", '<div id="px-captcha"></div>'),
    // A page that reaches a third-party host: the guard must stop it.
    "/outside": page("Outside", '<img src="https://example.invalid/pixel.png" alt="">'),
  };
}

/** Starts the fixture on a free port of 127.0.0.1. */
export async function startCaptchaFixture(): Promise<CaptchaFixture> {
  const pages = captchaPages();
  const requests: { host: string; path: string }[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    requests.push({ host: req.headers.host ?? "", path });
    const html = pages[path];
    if (path === "/favicon.ico") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (!html) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}`,
    host,
    pages,
    requests,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * The route a test registers on a context so any request to a host other than the fixture's
 * fails the test instead of reaching the network. `context` is the Patchright browser context;
 * it is typed loosely here so this helper needs no browser to import.
 */
export function outside(
  context: { route: (pattern: string, handler: RouteHandler) => Promise<unknown> },
  fixture: CaptchaFixture,
) {
  return context.route("**/*", async (route, request) => {
    const host = new URL(request.url()).host;
    if (host === fixture.host || request.url().startsWith("data:") || request.url().startsWith("about:")) {
      await route.continue();
      return;
    }
    await route.abort("blockedbyclient");
    throw new Error(`the fixture test reached ${host} (${request.url()}), which is not the fixture`);
  });
}

export type RouteHandler = (route: Route, request: { url: () => string }) => Promise<void>;

export interface Route {
  continue: () => Promise<void>;
  abort: (reason?: string) => Promise<void>;
}
