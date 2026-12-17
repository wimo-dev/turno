import { describe, expect, it } from "vitest";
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
});
