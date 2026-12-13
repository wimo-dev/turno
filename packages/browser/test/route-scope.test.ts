import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { AgentCode, ownBody } from "../src/agent-code.js";
import { siteKey } from "../src/redact.js";
import { routeScope } from "../src/route-scope.js";
import { upstream } from "../src/upstream.js";

const GLOBS = [
  "**/*",
  "**",
  "**/login",
  "**/*.js",
  "*.js",
  "/login",
  "https://bank.test/**",
  "https://BANK.test/app.js",
  "https://*.bank.test/**",
  "https://ba*.test/**",
  "https://{bank,other}.test/**",
  "https://bank.test/**/app.js",
  "http*://bank.test/**",
  "https://*/**",
  "https://bank.test:8443/**",
  "http://bank.test/**",
  "https://cdn.example/app.js",
  "https://cdn.example/**",
  "**/login?next=**",
  "https://bank.test/{a,b*}/x",
  "https://bank.test.evil.example/**",
  "https://evilbank.test/**",
  "\\*\\*/x",
];

const URLS = [
  "https://bank.test/",
  "https://bank.test/login",
  "https://bank.test/app.js",
  "https://bank.test:8443/app.js",
  "https://login.bank.test/a/b/app.js",
  "https://u:p@bank.test/login?next=/x",
  "http://bank.test/app.js",
  "https://bank.test/b123/x",
  "https://cdn.example/app.js",
  "https://bank.test.evil.example/",
  "https://evilbank.test/",
  "http://127.0.0.1:4321/login",
];

describe("routeScope", () => {
  it("never says no where Playwright's own expression matches an address of the site", () => {
    for (const glob of GLOBS) {
      const regex = new RegExp(upstream().core.iso.resolveGlobToRegexPattern(undefined, glob));
      const scope = routeScope(glob);
      expect(scope, glob).toBeDefined();
      for (const url of URLS) {
        if (!regex.test(url)) continue;
        expect(scope!.reachesSite(siteKey(new URL(url).origin)!), `${glob} on ${url}`).toBe(true);
        expect(scope!.reachesAny(), glob).toBe(true);
      }
    }
  });

  it("tells sites apart: scheme, other hosts, and a host that only contains the site's name", () => {
    const reaches = (glob: string, site = "https://bank.test") => routeScope(glob)!.reachesSite(site);
    expect(reaches("**/*")).toBe(true);
    expect(reaches("**")).toBe(true);
    expect(reaches("**/login")).toBe(true);
    expect(reaches("https://login.bank.test/**")).toBe(true);
    expect(reaches("https://*/**")).toBe(true);
    expect(reaches("https://bank.test:8443/**")).toBe(true);
    expect(reaches("https://cdn.example/**")).toBe(false);
    expect(reaches("http://bank.test/**")).toBe(false);
    expect(reaches("https://evilbank.test/**")).toBe(false);
    expect(reaches("https://bank.test.evil.example/**")).toBe(false);
    // `*` does not cross a slash: it matches no address at all.
    expect(reaches("*.js")).toBe(false);
    expect(routeScope("*.js")!.reachesAny()).toBe(false);
    expect(routeScope("https://cdn.example/app.js")!.reachesAny()).toBe(true);
  });

  it("resolves a relative pattern against the context's base URL, as Playwright does", () => {
    expect(routeScope("/login")!.reachesSite("https://bank.test")).toBe(false);
    expect(routeScope("/login", "https://bank.test/app/")!.reachesSite("https://bank.test")).toBe(true);
  });

  it("gives no scope for a glob Playwright rejects", () => {
    expect(routeScope("https://{bank.test/**")).toBeUndefined();
  });
});

/** A page whose frames are at these URLs. */
function page(urls: string[]): Page {
  return { frames: () => urls.map((url) => ({ url: () => url })) } as unknown as Page;
}

describe("AgentCode.routeRefusal", () => {
  it("refuses a route with a body of its own on a filled site, and any while a page holds a fill", () => {
    const code = new AgentCode();
    const body = (pattern: string) => ({ pattern, body: "<script></script>", contentType: "text/html" });
    expect(code.routeRefusal(body("**/*"), false)).toBeUndefined();
    code.filled(page(["https://login.bank.com/sign-in", "https://ads.net/frame", "about:blank"]));
    expect(code.routeRefusal(body("**/*"), false)).toMatch(
      /adds no route with a body of its own for "\*\*\/\*": .*https:\/\/bank\.com, https:\/\/ads\.net/,
    );
    expect(code.routeRefusal(body("https://static.bank.com/app.js"), false)).toMatch(/https:\/\/bank\.com/);
    expect(code.routeRefusal(body("https://cdn.example/app.js"), false)).toBeUndefined();
    expect(code.routeRefusal(body("https://cdn.example/app.js"), true)).toMatch(/while a page shows a document/);
    expect(code.routeRefusal(body("*.js"), true)).toBeUndefined();
    expect(code.routeRefusal(body("https://{x"), false)).toMatch(/could not be read the way Playwright matches it/);
    // A status alone blocks the request, and headers alone pass it on: neither has a body.
    for (const args of [
      { pattern: "**/*", status: 404 },
      { pattern: "**/*", status: 204, body: "" },
      { pattern: "**/*", headers: ["X-Test: 1"] },
      { pattern: "**/*", removeHeaders: "cookie" },
    ]) {
      expect(ownBody(args)).toBe(false);
      expect(code.routeRefusal(args, true)).toBeUndefined();
    }
  });
});
