import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import {
  NEAREST_MS,
  SeenRefs,
  nearestBlock,
  nearestIn,
  nearestJson,
  nearestOnPage,
  missingTarget,
  nearestSetting,
  similarity,
  wantedOf,
  wantedOfSelector,
} from "../src/nearest.js";
import { SENSITIVE_MARK, maskSnapshot } from "../src/sensitive.js";

const BEFORE = `- main [ref=e1]:
  - heading "Your cart" [level=1] [ref=e2]
  - button "Add to cart" [ref=e3]
  - link "Sign in" [ref=e4]
  - textbox "Email" [ref=e5]: alice@example.com`;

// The same page drawn again: the button got a new ref, its name changed a little.
const AFTER = `- main [ref=e1]:
  - heading "Your cart" [level=1] [ref=e2]
  - button "Added to cart" [ref=e9]
  - button "Sign in" [ref=e10]
  - link "Help" [ref=e11]
  - textbox "Email" [ref=e5]: alice@example.com
  - textbox "Password" [ref=e6]: hunter2`;

describe("SeenRefs", () => {
  it("remembers the role and name of each ref a session was shown, the last one shown winning", () => {
    const seen = new SeenRefs();
    seen.saw("a", `### Snapshot\n\`\`\`yaml\n${BEFORE}\n\`\`\``);
    expect(seen.get("a", "e3")).toEqual({ role: "button", name: "Add to cart" });
    expect(seen.get("a", "e4")).toEqual({ role: "link", name: "Sign in" });
    seen.saw("a", '# Changes since the last snapshot\n- button "Sign in" [ref=e4] [cursor=pointer]');
    expect(seen.get("a", "e4")).toEqual({ role: "button", name: "Sign in" });
    expect(seen.get("b", "e3")).toBeUndefined();
    seen.forget("a");
    expect(seen.get("a", "e3")).toBeUndefined();
  });

  it("knows nothing of a ref the session never saw", () => {
    const seen = new SeenRefs();
    seen.saw("a", BEFORE);
    expect(seen.get("a", "e99")).toBeUndefined();
  });

  it("reads quoted keys and snapshots in JSON, and never a line without a ref", () => {
    const seen = new SeenRefs();
    seen.saw("a", `- 'button "Save: cart" [ref=e1]'\n- "link \\"Help\\" [ref=e2]": value\n- button "No ref"`);
    expect(seen.get("a", "e1")).toEqual({ role: "button", name: "Save: cart" });
    expect(seen.get("a", "e2")).toEqual({ role: "link", name: "Help" });
    seen.saw(
      "a",
      JSON.stringify({
        snapshot: [{ role: "button", name: "Pay", ref: "e3", children: [{ role: "link", ref: "f1e4" }] }],
      }),
    );
    expect(seen.get("a", "e3")).toEqual({ role: "button", name: "Pay" });
    expect(seen.get("a", "f1e4")).toEqual({ role: "link" });
  });

  it("never keeps what a field holds", () => {
    const seen = new SeenRefs();
    seen.saw("a", BEFORE);
    expect(seen.get("a", "e5")).toEqual({ role: "textbox", name: "Email" });
    expect(JSON.stringify(seen.get("a", "e5"))).not.toContain("alice");
  });
});

describe("wantedOfSelector", () => {
  it.each([
    ['role=button[name="Sign in"]', { role: "button", name: "Sign in" }],
    ["internal:role=link[name='Help'i]", { role: "link", name: "Help" }],
    ["text=Add to cart", { name: "Add to cart" }],
    ['text="Add to cart"', { name: "Add to cart" }],
    ['button:has-text("Checkout")', { role: "button", name: "Checkout" }],
    ['a:text("Help")', { role: "link", name: "Help" }],
    ['[aria-label="Close dialog"]', { name: "Close dialog" }],
    ['input[placeholder="Search"]', { name: "Search" }],
    ["#sign-in-button", { name: "sign in button" }],
    ["text=Buy (USD)", { name: "Buy (USD)" }],
    ['text="Buy [now]"', { name: "Buy [now]" }],
    ["button#loginButton", { role: "button", name: "login Button" }],
  ])("%s", (selector, wanted) => {
    expect(wantedOfSelector(selector)).toEqual(wanted);
  });

  it("names no text for a selector of structure only", () => {
    expect(wantedOfSelector("div > span:nth-of-type(2)")).toBeUndefined();
  });
});

describe("similarity", () => {
  it("is 1 for the same name, case and spacing aside, and 0 for nothing in common", () => {
    expect(similarity("Sign  in", "sign in")).toBe(1);
    expect(similarity("abc", "xyz")).toBe(0);
  });

  it("counts a name held whole inside another", () => {
    expect(similarity("Sign in", "Sign in to continue")).toBeGreaterThanOrEqual(0.7);
  });
});

describe("nearestIn", () => {
  it("lists the same name in a new role, and a near name in the same role", () => {
    const button = nearestIn(AFTER, { role: "button", name: "Add to cart" }, "e3");
    expect(button.candidates.map((c) => [c.ref, c.reason])).toEqual([["e9", "same role, name 91% alike"]]);
    const link = nearestIn(AFTER, { role: "link", name: "Sign in" }, "e4");
    expect(link.candidates[0]).toMatchObject({ ref: "e10", reason: "same name, a button, not a link" });
  });

  it("puts the same role and name first, and counts the equals past the last listed", () => {
    const rows = Array.from({ length: 6 }, (_, i) => `  - button "Remove" [ref=e${20 + i}]`).join("\n");
    const page = `- list [ref=e1]:\n  - button "Removed" [ref=e2]\n${rows}`;
    const near = nearestIn(page, { role: "button", name: "Remove" }, "e7");
    expect(near.candidates.map((c) => c.ref)).toEqual(["e20", "e21", "e22"]);
    expect(near.more).toBe(3);
    expect(nearestBlock(near)).toContain("- and 3 more like the last one");
  });

  it("lists nothing below the floor, and nothing for a target without a name", () => {
    expect(nearestIn(AFTER, { role: "button", name: "Delete account" }).candidates).toEqual([]);
    expect(nearestIn(AFTER, { role: "button" }).candidates).toEqual([]);
  });

  it("never lists the ref that was not found", () => {
    expect(nearestIn(AFTER, { role: "textbox", name: "Email" }, "e5").candidates.map((c) => c.ref)).not.toContain("e5");
  });
});

describe("the block", () => {
  it("names role, name and ref only: no field's value, no masked secret", () => {
    const masked = maskSnapshot(AFTER, new Set(["e6"]));
    expect(masked).toContain(SENSITIVE_MARK);
    for (const wanted of [
      { role: "textbox", name: "Email" },
      { role: "textbox", name: "Password" },
      { role: "textbox", name: "Emails" },
    ]) {
      const near = nearestIn(masked, wanted);
      expect(near.candidates.length).toBeGreaterThan(0);
      const block = nearestBlock(near)!;
      const json = JSON.stringify(nearestJson(near));
      for (const out of [block, json]) {
        expect(out).not.toContain("alice@example.com");
        expect(out).not.toContain("hunter2");
        expect(out).not.toContain(SENSITIVE_MARK);
      }
    }
    expect(nearestBlock(nearestIn(masked, { role: "textbox", name: "Password" }))).toBe(
      '- textbox "Password" [ref=e6]: same role and name',
    );
  });

  it("is absent when there is no candidate", () => {
    expect(nearestBlock({ candidates: [], more: 0 })).toBeUndefined();
  });
});

/** A page whose snapshot answers after `ms`, or never. */
function fakePage(yaml: string, ms: number | "never"): Page & { asked: number } {
  const page = {
    asked: 0,
    isClosed: () => false,
    ariaSnapshot: () => {
      page.asked++;
      return ms === "never" ? new Promise<string>(() => {}) : new Promise<string>((r) => setTimeout(() => r(yaml), ms));
    },
  };
  return page as unknown as Page & { asked: number };
}

describe("nearestOnPage", () => {
  it("finds candidates in a snapshot taken in time", async () => {
    const near = await nearestOnPage(fakePage(AFTER, 5), { role: "button", name: "Add to cart" }, "e3");
    expect(near.candidates.map((c) => c.ref)).toEqual(["e9"]);
  });

  it("gives no candidates, not a slower answer, when the snapshot is late", async () => {
    for (const late of [NEAREST_MS + 500, "never"] as const) {
      const started = Date.now();
      const near = await nearestOnPage(fakePage(AFTER, late), { role: "button", name: "Add to cart" }, "e3");
      expect(near.candidates).toEqual([]);
      expect(Date.now() - started).toBeLessThan(NEAREST_MS + 150);
    }
  });

  it("keeps to its time on a huge page, and lists nothing once the time is gone", async () => {
    const huge = Array.from({ length: 15_000 }, (_, i) => `- button "Save cart" [ref=e${i + 1}]`).join("\n");
    const wanted = { role: "button", name: "Save cart ".repeat(200) };
    const started = Date.now();
    const near = await nearestOnPage(fakePage(huge, 0), wanted, "e0");
    expect(Date.now() - started).toBeLessThan(NEAREST_MS + 100);
    expect(near.candidates.length).toBeLessThanOrEqual(3);
    expect(nearestIn(huge, wanted, "e0", Date.now() - 1).candidates).toEqual([]);
  });

  it("takes no snapshot when there is nothing to look for or no time left", async () => {
    const page = fakePage(AFTER, 0);
    expect((await nearestOnPage(page, { role: "button" }, undefined)).candidates).toEqual([]);
    expect((await nearestOnPage(page, { name: "Help" }, undefined, Date.now() - 1)).candidates).toEqual([]);
    expect(page.asked).toBe(0);
  });
});

describe("missingTarget", () => {
  it.each([
    ["Ref e12 not found in the current page snapshot. Try capturing new snapshot.", "e12"],
    ["### Error\nNo element on the page has the ref f1e3 now. Take a snapshot for the current refs.", "f1e3"],
    ['"button:has-text("Go")" does not match any elements.', 'button:has-text("Go")'],
    ["No element matches #save on the page now (waited 5 s). Take a snapshot for the current refs.", "#save"],
    ["ELEMENT_GONE: Could not select an option in e7: the element is no longer on the page.\nNext: ...", "e7"],
  ])("%s", (error, target) => {
    expect(missingTarget(error)).toBe(target);
  });

  it("names nothing for another error, nor for a not-found line that is not the error", () => {
    expect(missingTarget("ELEMENT_COVERED: the button is under a banner")).toBeUndefined();
    expect(missingTarget('Error: "abc" and "text=Buy" does not match any elements.')).toBeUndefined();
    expect(
      missingTarget("### Error\nTimeout 5000ms exceeded.\n### Page\nRef e9 not found in the current page snapshot."),
    ).toBeUndefined();
  });

  it("goes with what the session was shown of a ref, and with the selector's words otherwise", () => {
    const seen = new SeenRefs();
    seen.saw("a", BEFORE);
    const shown = (ref: string) => seen.get("a", ref);
    expect(wantedOf("e3", shown)).toEqual({ role: "button", name: "Add to cart" });
    expect(wantedOf("e42", shown)).toBeUndefined();
    expect(wantedOf("text=Help", shown)).toEqual({ name: "Help" });
  });
});

describe("nearestSetting", () => {
  it("is off unless the flag or the environment says on, and the flag wins", () => {
    expect(nearestSetting(undefined, {})).toBe(false);
    expect(nearestSetting(undefined, { TURNO_BROWSER_NEAREST: "on" })).toBe(true);
    expect(nearestSetting("off", { TURNO_BROWSER_NEAREST: "on" })).toBe(false);
    expect(nearestSetting("on", {})).toBe(true);
  });
});
