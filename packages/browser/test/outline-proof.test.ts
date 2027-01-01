import { expect, it } from "vitest";
import { solveGeetest } from "../src/geetest.js";

/**
 * Throwaway: the fails-on-main half of #1257, on main's tree. No addon here, a Linux lane that has
 * a package for it: the slide's sentence must name the package to install, since a build does not
 * install one and the user's npm install left the optional package out. Main builds one sentence
 * for every case and names no package, so this reads main's real route and fails on its words.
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
    requests: async () => [
      { url: "https://shop.example.com/signup" },
      {
        url: "https://gcaptcha4.geetest.com/load?callback=cb",
        body: async () => 'cb({"status":"success","data":{"captcha_type":"slide","lot_number":"l"}})',
      },
    ],
    context: {} as never,
    input: { remember: () => undefined } as never,
    identity: { id: "slide", env: {} },
    settings: { consent: "full", captchaLocal: { geetest: "on" } },
    timeoutMs: 300,
    maxTotalMs: 1_000,
  });
  // On this Linux lane the platform has a package, so the sentence is about getting it: install it,
  // or build it from a checkout. Main names neither and says the platform has no build at all.
  expect(run.refusal).toMatch(/turno-browser-native-linux-|pnpm native:build/);
});
