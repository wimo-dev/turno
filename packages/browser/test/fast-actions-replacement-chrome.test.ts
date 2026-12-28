import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { coveredBeforeCall } from "../src/diagnose.js";
import { playwright } from "../src/upstream.js";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const reason = chromeUnavailable();
describe.skipIf(reason !== undefined)("replacement during an action check", () => {
  for (const fast of [false, true]) {
    it(`refuses typing under a persistent cover with fast actions ${fast ? "on" : "off"}`, async () => {
      const sb = sandbox();
      const browser = await playwright().chromium.launch({ channel: "chrome", headless: true, env: sb.env });
      try {
        const page = await browser.newPage();
        await page.setContent(
          '<div id="slot"><input id="field"></div><div role="dialog" style="position:fixed;inset:0;background:white">Cover</div>',
        );
        const actual = page.locator("#field");
        let replaced = false;
        const replace = async () => {
          if (replaced) return;
          replaced = true;
          await page.evaluate(() => {
            const field = document.querySelector("#field")!;
            const slot = field.parentElement!;
            field.remove();
            setTimeout(() => slot.appendChild(field.cloneNode(true)), 120);
          });
        };
        const locator = {
          count: async () => {
            const count = await actual.count();
            await replace();
            return count;
          },
          evaluate: actual.evaluate.bind(actual),
          evaluateAll: async (fn: (els: (HTMLElement | SVGElement)[], value: unknown) => unknown, arg: unknown) => {
            if (replaced) return actual.evaluateAll(fn, arg);
            replaced = true;
            const wrapped = () => undefined;
            wrapped.toString = () => `(els, arg) => {
              const field = els[0], slot = field.parentElement;
              field.remove();
              setTimeout(() => slot.appendChild(field.cloneNode(true)), 120);
              return (${fn.toString()})(els, arg);
            }`;
            return actual.evaluateAll(wrapped, arg);
          },
        };
        const guarded = { locator: () => locator } as unknown as Page;
        const result = await coveredBeforeCall(guarded, "browser_type", { target: "#field" }, false, undefined, fast);
        if (!result) await actual.fill("typed");
        expect((result?.content[0] as { text?: string } | undefined)?.text).toMatch(/^### Error\nELEMENT_COVERED:/);
        expect(await actual.inputValue()).toBe("");
      } finally {
        await browser.close();
        await stopSandboxProcesses(sb.home);
        sb.cleanup();
      }
    }, 30_000);
  }
});
