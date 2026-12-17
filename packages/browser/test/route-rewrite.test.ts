import type { Route } from "patchright-core";
import { describe, expect, it } from "vitest";
import { type RewriteAccess, type RewriteHandler, routeRewriteTool } from "../src/route-rewrite.js";

describe("browser_route_rewrite's rule", () => {
  it("sends a request it fails on unchanged, and counts it once, as failed", async () => {
    let handler: RewriteHandler | undefined;
    const rewrite = {
      context: { route: async (_p: string, h: RewriteHandler) => void (handler = h), unroute: async () => {} },
      rules: new Map(),
      carries: () => false,
      owns: () => true,
      admit: async () => undefined,
      added: async () => {},
      charge: async () => undefined,
    } as unknown as RewriteAccess;
    const params = { pattern: "**/api/a", request: { url: "https://app.example.com/api/b" } };
    const tool = routeRewriteTool();
    await tool.handle({ rewrite } as Parameters<typeof tool.handle>[0], params);
    const fallbacks: unknown[] = [];
    const request = {
      url: () => "https://app.example.com/api/a",
      serviceWorker: () => null,
      frame: () => ({ page: () => ({}) }),
      allHeaders: (): Promise<object> => Promise.reject(new Error("the page went away")),
      postDataBuffer: () => null,
    };
    const route = { request: () => request, fallback: async (o?: unknown) => void fallbacks.push(o) };
    await handler!(route as unknown as Route);
    // A fallback Chrome refuses: sent on unchanged, counted as failed and not as rewritten.
    request.allHeaders = () => Promise.resolve({});
    const refusing = {
      ...route,
      fallback: async (o?: unknown) => {
        fallbacks.push(o);
        if (o) throw new Error("not allowed");
      },
    };
    await handler!(refusing as unknown as Route);
    expect(fallbacks).toEqual([
      undefined,
      expect.objectContaining({ url: "https://app.example.com/api/b" }),
      undefined,
    ]);
    expect(handler!.line?.()).toBe(
      "**/api/a: url -> https://app.example.com/api/b; 0 rewritten, 2 unchanged (the rule failed on it)",
    );
  });
});
