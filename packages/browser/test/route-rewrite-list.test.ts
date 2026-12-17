import { describe, expect, it } from "vitest";
import type { RewriteHandler } from "../src/route-rewrite.js";
import { type RewriteAccess, routeRewriteTool } from "../src/route-rewrite.js";

/** A context whose route list holds what `entry` makes of each handler, as Playwright's `_routes` does. */
function access(entry: (handler: unknown) => object): RewriteAccess & { routes: { handler: unknown }[] } {
  const routes: { handler: unknown }[] = [];
  const context = {
    _routes: routes,
    route: async (_p: string, handler: unknown) => void routes.unshift({ handler, ...entry(handler) }),
    unroute: async (_p: string, handler: unknown) =>
      void routes.splice(
        routes.findIndex((r) => r.handler === handler),
        1,
      ),
  };
  const ok = async () => undefined;
  return {
    routes,
    context,
    rules: new Map(),
    carries: () => false,
    owns: () => true,
    admit: ok,
    added: async () => {},
    charge: ok,
  } as never;
}

describe("browser_route_rewrite", () => {
  it("refuses a rule when the browser's route list does not read as expected, and adds it when it does", async () => {
    const params = { pattern: "**/a", request: { url: "https://example.com/b" } };
    const off = access(() => ({}));
    const refused = await routeRewriteTool().handle({ rewrite: off } as never, params);
    expect([refused.isError, off.routes.length, off.rules.size]).toEqual([true, 0, 0]);
    expect(JSON.stringify(refused.content)).toMatch(/route list .* Nothing was added/);
    const on = access(() => ({ matches: () => true }));
    expect((await routeRewriteTool().handle({ rewrite: on } as never, params)).isError).toBeFalsy();
    expect([on.routes.length, on.rules.size]).toEqual([1, 1]);
  });

  it("charges a request's URL before it goes on unchanged from a rule that fails on it, and stops it when the pace does", async () => {
    for (const [answer, ended] of [
      [undefined, "fallback"],
      ["PACE_LIMIT: held", "abort"],
    ] as const) {
      const a = access(() => ({ matches: () => true }));
      const said: string[] = [];
      a.charge = async (_request, to) => {
        said.push(`charge ${to}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        said.push("answered");
        return answer;
      };
      await routeRewriteTool().handle({ rewrite: a } as never, {
        pattern: "**/g/*",
        request: { url: "https://example.com/h" },
      });
      let asked = 0;
      const request = {
        url: () => "https://example.com/g/1",
        serviceWorker: () => null,
        frame: () => ({ page: () => undefined }),
        allHeaders: async () => {
          asked++;
          throw new Error("gone");
        },
        postDataBuffer: () => null,
      };
      const route = {
        request: () => request,
        fallback: async () => void said.push("fallback"),
        abort: async () => void said.push("abort"),
      };
      await (a.rules.get("**/g/*") as RewriteHandler)(route as never);
      // The rule fails where it reads the headers, not before.
      expect(asked).toBe(1);
      expect(said).toEqual(["charge https://example.com/g/1", "answered", ended]);
    }
  });
});
