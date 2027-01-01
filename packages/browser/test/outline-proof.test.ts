import { expect, it } from "vitest";
import { solveGeetest } from "../src/geetest.js";

/**
 * Throwaway: the fails-on-main half of #1257, on main's tree and through main's own route. A Linux
 * lane has a package for the addon, so the slide's sentence has to say how to get it: install it,
 * or build it from a checkout. Main says neither; it prints one sentence for every case.
 */
it("main's slide sentence names the package to install on a platform that has one", async () => {
  const page = {
    on: () => undefined,
    off: () => undefined,
    evaluate: async () => 0,
    url: () => "https://shop.example.com/signup",
    locator: () => ({ first: () => ({ boundingBox: async () => ({ x: 0, y: 0, width: 40, height: 40 }), click: async () => undefined }) }),
    mouse: { move: async () => undefined, down: async () => undefined, up: async () => undefined },
  };
  const run = await solveGeetest({
    page: page as never,
    requests: async () => [],
    context: {} as never,
    input: { remember: () => undefined } as never,
    identity: { id: "slide", env: {} },
    settings: { consent: "full", captchaLocal: { geetest: "on" } },
    timeoutMs: 300,
    maxTotalMs: 1_000,
  });
  expect(run.refusal).toMatch(/turno-browser-native-linux-|pnpm native:build/);
});
