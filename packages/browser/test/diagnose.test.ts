import { describe, expect, it, vi } from "vitest";
import type { Page } from "patchright-core";
import { errorCode } from "../src/batch.js";
import {
  type Diagnosis,
  actionUnfinished,
  actionWasDone,
  coveredBeforeCall,
  explainFailure,
  failureMessage,
  isActionabilityFailure,
  neverStable,
  resolveFailure,
  stabilityUnanswered,
} from "../src/diagnose.js";

const TIMEOUT = `locator.click: Timeout 5000ms exceeded.
Call log:
  - waiting for locator('aria-ref=e7')
  - <div class="cookie">...</div> intercepts pointer events`;

describe("isActionabilityFailure", () => {
  it("is true for the timeouts of an action and false for a stale ref or another error", () => {
    expect(isActionabilityFailure(TIMEOUT)).toBe(true);
    expect(isActionabilityFailure("element is not enabled")).toBe(true);
    expect(isActionabilityFailure("Ref e9 not found in the current page snapshot. Try capturing new snapshot.")).toBe(
      false,
    );
    expect(isActionabilityFailure("net::ERR_NAME_NOT_RESOLVED")).toBe(false);
  });
});

describe("failureMessage", () => {
  const target = { role: "button", name: "Save", selector: "button#save" };

  it("names the element that covers the target and its buttons", () => {
    const d: Diagnosis = {
      state: "covered",
      target,
      cover: { role: "dialog", name: "We use cookies", selector: "div.cookie-banner" },
      buttons: ["Accept all", "Reject"],
    };
    const text = failureMessage("browser_click", "e7", d, TIMEOUT);
    expect(text).toBe(
      [
        'ELEMENT_COVERED: Could not click button "Save" (button#save), e7: dialog "We use cookies" (div.cookie-banner) covers it and would get the click instead.',
        'Next: close or answer that element first (it has "Accept all", "Reject"), then try again; take a new snapshot if the page changed.',
        "Playwright: locator.click: Timeout 5000ms exceeded.",
      ].join("\n"),
    );
  });

  it("says when the target is hidden, by what, disabled, read-only or gone, each with its code", () => {
    expect(
      failureMessage(
        "browser_click",
        "e7",
        { state: "hidden", target, because: { role: "navigation", name: "Menu", selector: "nav.menu" } },
        TIMEOUT,
      ),
    ).toMatch(
      /^ELEMENT_HIDDEN: .*it is not visible \(navigation "Menu" \(nav\.menu\) hides it\)\.\nNext: open the menu, tab or section that holds it/,
    );
    expect(
      failureMessage(
        "browser_type",
        "#email",
        { state: "disabled", target: { role: "textbox", name: "Email", selector: "input#email" } },
        TIMEOUT,
      ),
    ).toMatch(
      /^ELEMENT_DISABLED: Could not type into textbox "Email" \(input#email\), #email: it is disabled\.\nNext: do what enables it first/,
    );
    expect(failureMessage("browser_type", "e2", { state: "readonly", target }, TIMEOUT)).toMatch(
      /^ELEMENT_READONLY: .*it is read-only\./,
    );
    expect(failureMessage("browser_click", "e2", { state: "ok", target }, TIMEOUT)).toMatch(/^ELEMENT_NOT_STABLE: /);
    // Playwright never saw it hold still: it kept moving, and a link says where it goes.
    expect(
      failureMessage("browser_click", "e2", { state: "ok", target }, MOVING, " (a link to https://x.test/n)"),
    ).toMatch(
      /^ELEMENT_NOT_STABLE: Could not click button "Save" \(button#save\), e2 \(a link to https:\/\/x\.test\/n\) in time: it kept moving/,
    );
    expect(failureMessage("browser_hover", "e2", undefined, TIMEOUT)).toMatch(
      /^ELEMENT_GONE: Could not hover over e2: the element is no longer on the page\.\nNext: take a new snapshot/,
    );
  });
});

describe("explainFailure", () => {
  const result = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

  it("leaves successes, other tools, other errors and calls without a page alone", async () => {
    const ok = { content: [{ type: "text" as const, text: "### Result\nok" }] };
    expect(
      await explainFailure(undefined, "browser_click", { target: "e7" }, result(`### Error\n${TIMEOUT}`), false),
    ).toEqual(result(`### Error\n${TIMEOUT}`));
    const page = {} as never;
    expect(await explainFailure(page, "browser_click", { target: "e7" }, ok, false)).toBe(ok);
    const nav = result("### Error\nnet::ERR_NAME_NOT_RESOLVED");
    expect(await explainFailure(page, "browser_navigate", { url: "x" }, nav, false)).toBe(nav);
    const stale = result("### Error\nRef e9 not found in the current page snapshot. Try capturing new snapshot.");
    expect(await explainFailure(page, "browser_click", { target: "e9" }, stale, false)).toBe(stale);
  });
});

/** Playwright's error for a click that was done, then waited for the page it started. */
const DONE = `TimeoutError: locator.click: Timeout 1500ms exceeded.
Call log:
\u001b[2m  - waiting for locator('#send')\u001b[22m
\u001b[2m    - locator resolved to <button id="send">Send</button>\u001b[22m
\u001b[2m  - attempting click action\u001b[22m
\u001b[2m    - waiting for element to be visible, enabled and stable\u001b[22m
\u001b[2m    - element is visible, enabled and stable\u001b[22m
\u001b[2m    - performing click action\u001b[22m
\u001b[2m    - click action done\u001b[22m
\u001b[2m    - waiting for scheduled navigations to finish\u001b[22m`;

/** Playwright's error for a click on a target that never held still. */
const MOVING = `TimeoutError: locator.click: Timeout 1500ms exceeded.
Call log:
  - waiting for locator('#login')
  - attempting click action
    2 × waiting for element to be visible, enabled and stable
      - element is not stable
    - retrying click action
    9 × waiting for element to be visible, enabled and stable
      - element is not stable`;

/**
 * Playwright's error when the time ran out during its first wait for the target to hold still,
 * before any verdict: on a busy machine that first check can take the whole action timeout.
 */
const UNANSWERED = `TimeoutError: locator.click: Timeout 1442ms exceeded.
Call log:
\u001b[2m  - waiting for locator('#login')\u001b[22m
\u001b[2m    - locator resolved to <a id="login" href="#">Sign in</a>\u001b[22m
\u001b[2m  - attempting click action\u001b[22m
\u001b[2m    - waiting for element to be visible, enabled and stable\u001b[22m`;

describe("resolveFailure", () => {
  const result = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
  const target = { role: "link", name: "Sign in", selector: "a#login" };
  /**
   * A page whose target answers the look with `look`, the topmost check with `topmost`, and the
   * landing read after the click with `seen` (throws when it is an Error); the click sends the
   * target's frame to `navigatesTo`, `own` is the target's own link address and `here` the
   * address of the target's frame.
   */
  const pageWith = (
    look: Diagnosis | undefined,
    topmost: boolean,
    seen: { armed: boolean; seen?: boolean; outside?: string } | Error = { armed: true, seen: true },
    navigatesTo?: string,
    own: string | null = "https://example.com/sign-in",
    here = "https://example.com/home",
    answers: {
      motion?: "moves" | "still" | "no-frames" | "never";
      findMs?: Record<string, number>;
      /** The click throws this once it is made (and has sent the frame to `navigatesTo`, if any). */
      clickThrows?: Error;
    } = {},
  ) => {
    const clicks: unknown[] = [];
    const listeners: ((f: unknown) => void)[] = [];
    const frame = {
      url: () => here,
      evaluate: async (fn: { name: string }) => {
        if (fn.name !== "landing") throw new Error(`unexpected ${fn.name}`);
        if (seen instanceof Error) throw seen;
        return seen;
      },
    };
    const clicked = (options: unknown) => {
      clicks.push(options);
      if (navigatesTo)
        for (const l of listeners) l({ isNavigationRequest: () => true, frame: () => frame, url: () => navigatesTo });
      if (answers.clickThrows) throw answers.clickThrows;
    };
    const page = {
      on: (_: string, l: (f: unknown) => void) => listeners.push(l),
      off: (_: string, l: (f: unknown) => void) => listeners.splice(listeners.indexOf(l), 1),
      locator: () => ({
        count: async () => (look ? 1 : 0),
        // As in Playwright, the timeout bounds finding the element only, never the evaluation.
        evaluate: async (fn: { name: string }, _arg?: unknown, options?: { timeout?: number }) => {
          if (fn.name === "linkOf") return null;
          const ms = answers.findMs?.[fn.name] ?? 0;
          if (options?.timeout !== undefined && ms > options.timeout)
            throw new Error(`locator.evaluate: Timeout ${options.timeout}ms exceeded.`);
          await new Promise((r) => setTimeout(r, ms));
          if (fn.name === "movesOnScreen")
            return answers.motion === "never" ? new Promise(() => {}) : (answers.motion ?? "moves");
          return fn.name === "topmostAtCenter" ? topmost : fn.name === "armLanding" ? own : look;
        },
        elementHandle: async () => ({ ownerFrame: async () => frame, dispose: async () => {} }),
        click: async (options: unknown) => clicked(options),
        dblclick: async (options: unknown) => clicked({ dbl: true, ...(options as object) }),
        first() {
          return this;
        },
      }),
    } as unknown as Page;
    return { page, clicks, listeners };
  };

  // A popup the click opened shows an alert before Playwright logs the click as done: the alert
  // holds the tab's scripts, so the click times out, and a look at its target would wait out its
  // second and call the target gone. Here the look takes longer than that, as on a held page.
  it("answers a failure while a dialog of another page of the tab's family holds it with the dialog, without a look", async () => {
    let looked = 0;
    const held = {
      locator: () => ({
        first() {
          return this;
        },
        count: async () => 1,
        evaluate: async () => {
          looked++;
          await new Promise((r) => setTimeout(r, 1_200));
          throw new Error("locator.evaluate: Timeout 1000ms exceeded.");
        },
      }),
    } as unknown as Page;
    const modal = ['- ["alert" dialog with message "Left open"] in another page of this tab\'s family'];
    const unfinished =
      "locator.click: Timeout 4991ms exceeded.\nCall log:\n  - waiting for locator('#pop')\n  - performing click action";
    const started = performance.now();
    const res = await resolveFailure(
      held,
      "browser_click",
      { target: "#pop" },
      result(`### Error\n${unfinished}`),
      false,
      modal,
    );
    expect(performance.now() - started).toBeLessThan(500);
    expect(looked).toBe(0);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe(
      `### Error\nbrowser_click did not finish once a dialog opened in another page of this tab's family, which holds this tab's scripts. What it did in the browser stays done. Answer the dialog with browser_handle_dialog, then look at the page before you try it again.\nPlaywright: locator.click: Timeout 4991ms exceeded.\n### Modal state\n${modal[0]}`,
    );
  });

  // Playwright logged the click as done, and only the wait after it ran out: the answer stays that
  // the click was done, even while a dialog of another page of the family holds the tab.
  it("answers a click logged as done as done, also while a dialog of another page of the tab's family holds it", async () => {
    const modal = ['- ["alert" dialog with message "Left open"] in another page of this tab\'s family'];
    const page = { locator: () => ({}) } as unknown as Page;
    const res = await resolveFailure(
      page,
      "browser_click",
      { target: "#pop" },
      result(`### Error\n${DONE}`),
      false,
      modal,
    );
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toMatch(/^### Result\nThe click was done\./);
  });

  it("tells a click that was done, and a target that never held still, from the rest", () => {
    expect(actionWasDone(DONE)).toBe(true);
    expect(actionWasDone(DONE.replace("click action done", "trial click action done"))).toBe(false);
    expect(actionWasDone(MOVING)).toBe(false);
    expect(actionWasDone(TIMEOUT)).toBe(false);
    expect(neverStable(MOVING)).toBe(true);
    expect(neverStable(DONE)).toBe(false);
    expect(neverStable(TIMEOUT)).toBe(false);
    expect(neverStable(UNANSWERED)).toBe(false);
    expect(stabilityUnanswered(UNANSWERED)).toBe(true);
    // The time can also run out between finding the target and the first check.
    expect(stabilityUnanswered(UNANSWERED.split("\n").slice(0, 4).join("\n"))).toBe(true);
    for (const other of [
      MOVING,
      DONE,
      TIMEOUT,
      `${UNANSWERED}\n    - element is not visible`,
      `${UNANSWERED}\n    - element was detached from the DOM, retrying`,
    ])
      expect(stabilityUnanswered(other), other).toBe(false);
  });

  it("clicks a target whose time ran out before Playwright saw whether it holds still, once turno sees it move", async () => {
    const moving = pageWith({ state: "ok", target }, true);
    const res = await resolveFailure(moving.page, "browser_click", { target: "#login" }, result(UNANSWERED), false);
    expect(res.isError, textOf(res)).toBeUndefined();
    expect(textOf(res)).toMatch(
      /^### Result\nClicked link "Sign in" \(a#login\), #login where it was: it never stopped moving/,
    );
    expect(moving.clicks).toHaveLength(1);
    // Still now: no click, and the error says what it says for any target that was not ready in time.
    const still = pageWith({ state: "ok", target }, true, undefined, undefined, undefined, undefined, {
      motion: "still",
    });
    const stays = await resolveFailure(still.page, "browser_click", { target: "#login" }, result(UNANSWERED), false);
    expect(stays.isError).toBe(true);
    expect(textOf(stays)).toMatch(
      /^### Error\nELEMENT_NOT_STABLE: Could not click link "Sign in" \(a#login\), #login in time/,
    );
    expect(still.clicks).toEqual([]);
  });

  it("gives each check before the one click as long as the click to find the target, so a slow find does not cancel it", async () => {
    // On a busy machine each check takes 700 ms to find the target.
    const { page, clicks } = pageWith({ state: "ok", target }, true, undefined, undefined, undefined, undefined, {
      findMs: { inspect: 700, movesOnScreen: 700, topmostAtCenter: 700, armLanding: 700 },
    });
    const res = await resolveFailure(page, "browser_click", { target: "#login" }, result(UNANSWERED), false);
    expect(res.isError, textOf(res)).toBeUndefined();
    expect(clicks).toHaveLength(1);
  });

  it("does not click, and says so as an error, when the page draws no frames to tell whether the target moves", async () => {
    const none = pageWith({ state: "ok", target }, true, undefined, undefined, undefined, undefined, {
      motion: "no-frames",
    });
    const res = await resolveFailure(none.page, "browser_click", { target: "#login" }, result(UNANSWERED), true);
    expect(res.isError).toBe(true);
    expect(JSON.parse(textOf(res))).toMatchObject({ code: "ELEMENT_NOT_STABLE", clicked: false });
    expect(JSON.parse(textOf(res)).error).toMatch(/the page drew no animation frames for 3.5 s/);
    expect(none.clicks).toEqual([]);
  });

  it("stops waiting for a motion check that never answers, and does not click", async () => {
    vi.useFakeTimers();
    try {
      const stuck = pageWith({ state: "ok", target }, true, undefined, undefined, undefined, undefined, {
        motion: "never",
      });
      const pending = resolveFailure(stuck.page, "browser_click", { target: "#login" }, result(UNANSWERED), false);
      await vi.advanceTimersByTimeAsync(5_500);
      const res = await pending;
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(
        /^### Error\nELEMENT_NOT_STABLE: Could not click link "Sign in" \(a#login\), #login in time: Playwright gave no verdict/,
      );
      expect(stuck.clicks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a click that was done as done, never as a failure to click again", async () => {
    const { page, clicks } = pageWith(undefined, false);
    const res = await resolveFailure(page, "browser_click", { target: "#send" }, result(`### Error\n${DONE}`), false);
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toMatch(/^### Result\nThe click was done\. .*\nNext: .*do not click #send again\.$/s);
    expect(clicks).toEqual([]);
    const json = await resolveFailure(
      page,
      "browser_click",
      { target: "#send" },
      result(JSON.stringify({ isError: true, error: DONE })),
      true,
    );
    expect(JSON.parse(textOf(json))).toEqual({ result: expect.stringMatching(/^The click was done\./) });
  });

  it("does not call a click that stalled while it was being sent unstable or covered, and does not click again", async () => {
    // As Playwright logged it on a busy machine: every check passed, and the click never finished.
    const STALLED = `TimeoutError: locator.click: Timeout 4977ms exceeded.
Call log:
\u001b[2m  - waiting for locator('aria-ref=f1e20')\u001b[22m
\u001b[2m    - locator resolved to <a target="_blank" href="/tabs/report/8">Report 8</a>\u001b[22m
\u001b[2m  - attempting click action\u001b[22m
\u001b[2m    - waiting for element to be visible, enabled and stable\u001b[22m
\u001b[2m    - element is visible, enabled and stable\u001b[22m
\u001b[2m    - scrolling into view if needed\u001b[22m
\u001b[2m    - done scrolling\u001b[22m
\u001b[2m    - performing click action\u001b[22m`;
    const { page, clicks } = pageWith({ state: "ok", target }, true);
    const res = await resolveFailure(page, "browser_click", { target: "#login" }, result(STALLED), false);
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).not.toMatch(/ELEMENT_|probably moving or covered/);
    expect(text).toContain(
      'Could not click link "Sign in" (a#login), #login in time, although Playwright had found it visible, enabled and stable and was already sending the click: the page had not taken the whole click when the time ran out',
    );
    expect(text).toContain("The press may have landed and the click may still have run.");
    expect(text).toContain("Next: take a snapshot (browser_snapshot) to see whether it worked before trying again.");
    expect(text).toContain("Playwright: TimeoutError: locator.click: Timeout 4977ms exceeded.");
    expect(clicks).toEqual([]);
    const json = await resolveFailure(
      page,
      "browser_click",
      { target: "#login" },
      result(JSON.stringify({ isError: true, error: STALLED })),
      true,
    );
    expect(errorCode(text.replace(/^### Error\n/, ""))).toBe("TIMEOUT");
    // No element code in JSON either: the target is fine, and a batch step reads TIMEOUT from the message.
    expect(JSON.parse(textOf(json))).toEqual({ isError: true, error: text.replace(/^### Error\n/, "") });
  });

  it("does not call a stalled click covered when what covers the target came after it passed its checks", () => {
    const STALLED = `TimeoutError: locator.click: Timeout 4977ms exceeded.
Call log:
  - waiting for locator('aria-ref=e7')
  - attempting click action
    - waiting for element to be visible, enabled and stable
    - element is visible, enabled and stable
    - scrolling into view if needed
    - done scrolling
    - performing click action`;
    const d: Diagnosis = {
      state: "covered",
      target,
      cover: { role: "dialog", name: "Saved", selector: "div.modal" },
      buttons: ["Close"],
    };
    const text = failureMessage("browser_click", "e7", d, STALLED);
    expect(text).not.toMatch(/ELEMENT_|would get the click instead/);
    expect(text).toContain(
      'Could not click link "Sign in" (a#login), e7 in time, although Playwright had found it visible, enabled and stable and was already sending the click',
    );
    expect(text).toContain('dialog "Saved" (div.modal) covers it now, which the click may have opened.');
    expect(text).toContain("Next: take a snapshot (browser_snapshot) to see whether it worked before trying again.");
    expect(errorCode(text)).toBe("TIMEOUT");
    // When Playwright saw the cover take the click, it is the cover's failure.
    const intercepted = `${STALLED}\n    - <div class="modal"> intercepts pointer events`;
    expect(failureMessage("browser_click", "e7", d, intercepted)).toMatch(/^ELEMENT_COVERED: /);
  });

  it("words a hover that stalled while it was being sent without claiming the target was enabled", async () => {
    const STALLED = `TimeoutError: locator.hover: Timeout 4977ms exceeded.
Call log:
\u001b[2m  - waiting for locator('aria-ref=f1e20')\u001b[22m
\u001b[2m  - attempting hover action\u001b[22m
\u001b[2m    - waiting for element to be visible and stable\u001b[22m
\u001b[2m    - element is visible and stable\u001b[22m
\u001b[2m    - performing hover action\u001b[22m`;
    const { page } = pageWith({ state: "ok", target }, true);
    const res = await resolveFailure(page, "browser_hover", { target: "#login" }, result(STALLED), false);
    const text = textOf(res);
    expect(text).toContain("although Playwright had found it visible and stable and was already sending the hover");
    expect(text).toContain("the page had not taken the whole hover when the time ran out");
    // A hover presses nothing: the pointer may have reached the target.
    expect(text).toContain("The pointer may have reached it and the hover may still have run.");
    expect(text).not.toMatch(/enabled|press/);
  });

  it("clicks a moving target once where it is, with the call's button and modifiers", async () => {
    const { page, clicks } = pageWith({ state: "ok", target }, true);
    const args = { target: "#login", button: "right", modifiers: ["Shift"] };
    const res = await resolveFailure(page, "browser_click", args, result(`### Error\n${MOVING}`), false);
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toMatch(
      /^### Result\nClicked link "Sign in" \(a#login\), #login where it was: it never stopped moving/,
    );
    expect(clicks).toEqual([{ force: true, timeout: 2000, button: "right", modifiers: ["Shift"] }]);
    const dbl = pageWith({ state: "ok", target }, true);
    await resolveFailure(dbl.page, "browser_click", { target: "#login", doubleClick: true }, result(MOVING), false);
    expect(dbl.clicks).toEqual([{ dbl: true, force: true, timeout: 2000 }]);
  });

  it("says so when the one click on a moving target landed on another element, which turno cancelled", async () => {
    const { page, clicks } = pageWith({ state: "ok", target }, true, {
      armed: true,
      seen: false,
      outside: 'a#next "Next slide"',
    });
    const res = await resolveFailure(
      page,
      "browser_click",
      { target: "#login" },
      result(`### Error\n${MOVING}`),
      false,
    );
    expect(clicks).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(
      /^### Error\nELEMENT_NOT_STABLE: .*#login kept moving, and the one click turno made where it was landed on a#next "Next slide" instead\. turno cancelled that click, so that element's handlers and links did not run/s,
    );
    const json = pageWith({ state: "ok", target }, true, { armed: true, seen: false, outside: "button#other" });
    const j = await resolveFailure(json.page, "browser_click", { target: "#login" }, result(MOVING), true);
    expect(JSON.parse(textOf(j))).toMatchObject({
      isError: true,
      code: "ELEMENT_NOT_STABLE",
      landedOn: "button#other",
    });
  });

  it("never says Clicked when it cannot see where the click went, unless the page navigated", async () => {
    // No event reached the page, and nothing navigated.
    for (const seen of [{ armed: true, seen: false }, { armed: false }, new Error("Execution context was destroyed")]) {
      const { page, listeners } = pageWith({ state: "ok", target }, true, seen);
      const res = await resolveFailure(page, "browser_click", { target: "#login" }, result(MOVING), false);
      expect(res.isError, JSON.stringify(seen)).toBe(true);
      expect(textOf(res)).toMatch(/^### Error\nELEMENT_NOT_STABLE: .*cannot confirm the click reached it/s);
      expect(listeners).toHaveLength(0);
      const j = await resolveFailure(page, "browser_click", { target: "#login" }, result(MOVING), true);
      expect(JSON.parse(textOf(j))).toMatchObject({ code: "ELEMENT_NOT_STABLE", confirmed: false });
    }
    // The page went to the target's own address (a redirect hop counts) and the watch went with the document.
    const gone = new Error("Execution context was destroyed");
    const nav = pageWith({ state: "ok", target }, true, gone, "https://example.com/sign-in#top");
    const res = await resolveFailure(nav.page, "browser_click", { target: "#login" }, result(MOVING), false);
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toMatch(/Clicked .* The page went to the target's own address/);
    // A navigation elsewhere (a neighbour's link, a router of the page) proves nothing.
    for (const [to, own] of [
      ["https://example.com/next-slide", "https://example.com/sign-in"],
      ["https://example.com/anywhere", null],
    ] as const) {
      const other = pageWith({ state: "ok", target }, true, gone, to, own);
      const r = await resolveFailure(other.page, "browser_click", { target: "#login" }, result(MOVING), false);
      expect(r.isError, to).toBe(true);
      expect(textOf(r)).toMatch(/cannot confirm the click reached it/);
    }
    // An own address that is this page (href="#", a form that posts to itself): a reload proves nothing.
    for (const own of ["https://example.com/home#", "https://example.com/home"]) {
      const self = pageWith({ state: "ok", target }, true, gone, "https://example.com/home", own);
      const r = await resolveFailure(self.page, "browser_click", { target: "#login" }, result(MOVING), false);
      expect(r.isError, own).toBe(true);
      expect(textOf(r)).toMatch(/goes to this same page, so a reload of it proves nothing/);
    }
  });

  it("reports the one click as made when Playwright says it was sent before it threw, as unconfirmed when it was being sent, and as not made otherwise", async () => {
    // Playwright sent the click, then waited for the page it started, which ran out the click's time.
    const late = new Error(`locator.click: Timeout 2000ms exceeded.
Call log:
  - waiting for locator('#login')
    - locator resolved to <a id="login" href="/sign-in">Sign in</a>
  - attempting click action
    - scrolling into view if needed
    - done scrolling
    - forcing action
    - performing click action
    - click action done
    - waiting for scheduled navigations to finish`);
    // The target went away before the click was sent: Playwright was still looking for it.
    const lost = new Error(`locator.click: Timeout 2000ms exceeded.
Call log:
  - waiting for locator('#login')`);
    // A handler of the page held it while Playwright was sending the click: it may have run.
    const held = new Error(late.message.replace(/\n\s*- click action done[\s\S]*$/, ""));
    expect(actionUnfinished(held.message)).toBe(true);
    for (const other of [late, lost]) expect(actionUnfinished(other.message)).toBe(false);
    const gone = new Error("Execution context was destroyed");
    const neighbour = "https://example.com/next-slide";
    const own = "https://example.com/sign-in";
    const run = async (
      navigatesTo: string | undefined,
      clickThrows: Error,
      seen: { armed: boolean; seen?: boolean; outside?: string } | Error = gone,
    ) => {
      const p = pageWith({ state: "ok", target }, true, seen, navigatesTo, undefined, undefined, { clickThrows });
      const res = await resolveFailure(p.page, "browser_click", { target: "#login" }, result(MOVING), false);
      expect(p.clicks).toHaveLength(1);
      expect(p.listeners).toHaveLength(0);
      return res;
    };
    // To a neighbour's address: made, but unconfirmed, and the page it started is still loading,
    // so the agent is told to wait for it, not to look at the page from before the click.
    const other = await run(neighbour, late);
    expect(other.isError).toBe(true);
    expect(textOf(other)).toMatch(
      /ELEMENT_NOT_STABLE: .*turno clicked once where it was, but cannot confirm the click reached it: .*a page started loading during the click, but not at the target's own link or form address\. The click may have done something else\. That page had not answered .* keeps loading in this tab/s,
    );
    expect(textOf(other)).toMatch(
      /\nNext: wait for that page to load \(browser_wait_for\) before a snapshot; do not click #login again\.$/,
    );
    expect(textOf(other)).not.toMatch(/take a snapshot/);
    // To the target's own address: the same evidence as a click that did not throw.
    const mine = await run(own, late);
    expect(mine.isError).toBeUndefined();
    expect(textOf(mine)).toMatch(
      /Clicked .* The page is going to the target's own address, and had not answered .*keeps loading in this tab/s,
    );
    expect(textOf(mine)).toMatch(/\nNext: wait for that page to load \(browser_wait_for\)/);
    // Being sent when the time ran out: unconfirmed whatever turno saw or the page did, and the
    // agent waits instead of clicking again.
    for (const navigatesTo of [neighbour, own, undefined]) {
      const unsure = await run(navigatesTo, held, { armed: true, seen: true });
      expect(unsure.isError, String(navigatesTo)).toBe(true);
      expect(textOf(unsure)).toMatch(
        /ELEMENT_NOT_STABLE: .*turno started one click where it was, but cannot confirm it reached the target: the page had not taken the whole click/,
      );
      expect(textOf(unsure)).toMatch(
        /\nNext: wait for the page to settle \(browser_wait_for\) before a snapshot; do not click #login again\.$/,
      );
      expect(textOf(unsure)).not.toMatch(/take a snapshot|Clicked |GONE/);
    }
    // Cancelled on another element while a page started loading: the click did not start it, and
    // the target never got it, so the agent waits and then decides.
    const cancelled = await run(neighbour, late, { armed: true, outside: "link “Next slide”" });
    expect(cancelled.isError).toBe(true);
    expect(textOf(cancelled)).toMatch(
      /landed on link “Next slide” instead\. turno cancelled that click, .*\. A page started loading meanwhile and had not answered .*keeps loading in this tab/s,
    );
    expect(textOf(cancelled)).toMatch(
      /\nNext: wait for that page to load \(browser_wait_for\), then see whether #login still needs a click\.$/,
    );
    expect(textOf(cancelled)).not.toMatch(/click started|do not click/);
    // Not sent: a navigation the page made by itself meanwhile (a timer, a meta refresh), even to
    // the target's own address, is no proof of a click, and neither is a throw with none.
    for (const navigatesTo of [neighbour, own, undefined]) {
      const not = await run(navigatesTo, lost);
      expect(not.isError, String(navigatesTo)).toBe(true);
      expect(textOf(not)).toMatch(/^### Error\nELEMENT_(GONE|NOT_STABLE): Could not click/);
      expect(textOf(not)).not.toMatch(/clicked once|Clicked /);
    }
  });

  it("does not click a moving target that something covers, is hidden or gone, nor for another tool", async () => {
    for (const [look, topmost, tool] of [
      [{ state: "ok", target }, false, "browser_click"],
      [{ state: "covered", target, cover: target, buttons: [] }, true, "browser_click"],
      [{ state: "hidden", target }, true, "browser_click"],
      [undefined, true, "browser_click"],
      [{ state: "ok", target }, true, "browser_hover"],
    ] as const) {
      const { page, clicks } = pageWith(look as Diagnosis | undefined, topmost);
      const res = await resolveFailure(page, tool, { target: "#login" }, result(`### Error\n${MOVING}`), false);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/^### Error\nELEMENT_/);
      expect(clicks).toEqual([]);
    }
  });
});

describe("coveredBeforeCall", () => {
  const target = { role: "button", name: "Save", selector: "button#save" };
  const covered = (selector: string): Diagnosis => ({
    state: "covered",
    target,
    cover: { role: "dialog", name: "We use cookies", selector },
    buttons: ["Accept all"],
  });
  /** A page whose one element answers each look with the next diagnosis in `looks`. */
  const pageWith = (looks: (Diagnosis | Error)[], count = 1) => {
    const seen: unknown[] = [];
    const page = {
      locator: () => ({
        count: async () => count,
        evaluate: async (_fn: unknown, scroll: unknown) => {
          seen.push(scroll);
          const next = looks.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      }),
    } as unknown as Page;
    return { page, seen };
  };
  const noWait = async () => {};

  it("refuses the call when the same element covers the target twice, without scrolling", async () => {
    const { page, seen } = pageWith([covered("div.cookie"), covered("div.cookie")]);
    const res = await coveredBeforeCall(page, "browser_click", { target: "#save" }, false, noWait);
    expect(res?.isError).toBe(true);
    const text = (res!.content[0] as { text: string }).text;
    expect(text).toMatch(
      /^### Error\nELEMENT_COVERED: Could not click button "Save" \(button#save\), #save: dialog "We use cookies" \(div\.cookie\) covers it/,
    );
    expect(text).toContain("turno: the call did not run: the target is covered");
    expect(seen).toEqual([false, false]);
  });

  it("lets the call run when the cover goes or changes, the target is free, unknown, not one element, or the tool is not diagnosed", async () => {
    const run = (looks: (Diagnosis | Error)[], tool = "browser_click", count = 1) =>
      coveredBeforeCall(pageWith(looks, count).page, tool, { target: "#save" }, false, noWait);
    expect(await run([covered("div.cookie"), { state: "ok", target }])).toBeUndefined();
    expect(await run([covered("div.cookie"), covered("div.other")])).toBeUndefined();
    expect(await run([{ state: "ok", target }])).toBeUndefined();
    expect(await run([new Error("Timeout")])).toBeUndefined();
    expect(await run([covered("div.cookie"), covered("div.cookie")], "browser_click", 2)).toBeUndefined();
    expect(await run([covered("div.cookie"), covered("div.cookie")], "browser_snapshot")).toBeUndefined();
    expect(await coveredBeforeCall(undefined, "browser_click", { target: "#save" }, false, noWait)).toBeUndefined();
  });

  it("uses one combined read when fast actions are on", async () => {
    let calls = 0;
    const page = {
      locator: () => ({
        evaluateAll: async (_fn: unknown, scroll: unknown) => {
          expect(scroll).toBe(false);
          calls++;
          return covered("div.cookie");
        },
      }),
    } as unknown as Page;
    const result = await coveredBeforeCall(page, "browser_click", { target: "#save" }, false, noWait, true);
    expect(result?.isError).toBe(true);
    expect(calls).toBe(2);
  });

  it("rechecks a detached target and refuses if it cannot be read", async () => {
    let attempts = 0;
    const locator = {
      evaluateAll: async () => ({ state: "detached" }),
      evaluate: async () => {
        attempts++;
        throw new Error("gone");
      },
    };
    const page = { locator: () => locator } as unknown as Page;
    const result = await coveredBeforeCall(page, "browser_type", { target: "#save" }, false, noWait, true);
    expect(attempts).toBe(1);
    expect(result?.isError).toBe(true);
    expect((result!.content[0] as { text: string }).text).toMatch(/^### Error\nELEMENT_GONE:/);
  });

  it("answers in JSON when the call asked for it", async () => {
    const { page } = pageWith([covered("div.cookie"), covered("div.cookie")]);
    const res = await coveredBeforeCall(page, "browser_click", { target: "#save" }, true, noWait);
    expect(JSON.parse((res!.content[0] as { text: string }).text)).toMatchObject({
      isError: true,
      code: "ELEMENT_COVERED",
      cover: { role: "dialog", name: "We use cookies", selector: "div.cookie" },
    });
  });
});
