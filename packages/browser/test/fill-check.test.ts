import { describe, expect, it } from "vitest";
import { step } from "../src/fill-check.js";

/**
 * The isolated step of `fill-check.ts` on a stub page: a site's password field in a frame whose
 * top-level page is of another origin, which the frame can neither read (`top.origin` throws)
 * nor see in its ancestors' list (the browser lists it as "null").
 */

const SITE = "https://app.example.com";
const UNREAD = "the top-level page's origin could not be read";

/** A password field in a frame of `SITE` that cannot tell its top's origin. */
function field(): Element {
  const win = {
    origin: SITE,
    get top(): Window {
      throw new Error("Blocked a frame from accessing a cross-origin frame.");
    },
    location: { ancestorOrigins: { length: 1, 0: "null" } },
  };
  const doc = { defaultView: win, activeElement: null };
  return {
    ownerDocument: doc,
    isConnected: true,
    tagName: "INPUT",
    type: "password",
    closest: () => null,
    getAttribute: () => null,
  } as unknown as Element;
}

const read = (top?: string) =>
  step(field(), {
    mode: "read",
    kind: "password",
    origins: [SITE],
    name: "password",
    op: "read",
    ...(top !== undefined ? { top } : {}),
  });

describe("the fill step when a frame cannot read its top-level page's origin", () => {
  it("goes on when the origin read before the step is one of the site's", () => {
    expect(read(SITE)).toEqual({});
  });

  it("refuses when the origin read before the step is another one, and names it", () => {
    expect(read("https://other.example.net").reason).toBe(
      `the page moved to https://other.example.net, not one of the site's origins (${SITE})`,
    );
  });

  it("refuses with no origin read before the step, or an opaque one, naming no origin", () => {
    expect(read()).toEqual({ reason: UNREAD });
    expect(read("null")).toEqual({ reason: UNREAD });
  });
});

/** An option of a stub select. */
interface Option {
  value: string;
  label: string;
  selected: boolean;
}

/** A profile select of `SITE` in a top-level page of `SITE`, holding `chosen` (or no option). */
function select(chosen: string | null) {
  const win = {
    origin: SITE,
    top: { origin: SITE },
    location: { ancestorOrigins: { length: 0 } },
    getComputedStyle: () => ({ visibility: "visible" }),
  };
  let current: Option | null = null;
  const options: Option[] = [];
  const el = {
    ownerDocument: { defaultView: win, activeElement: null },
    isConnected: true,
    tagName: "SELECT",
    multiple: false,
    options,
    get selectedIndex() {
      return current ? options.indexOf(current) : -1;
    },
    set selectedIndex(i: number) {
      current = options[i] ?? null;
    },
    closest: () => null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    dispatchEvent: () => true,
  };
  for (const value of ["client", "staff"]) {
    const option: Option = {
      value,
      label: value,
      get selected() {
        return current === option;
      },
      set selected(on: boolean) {
        if (on) current = option;
      },
    };
    options.push(option);
  }
  if (chosen) current = options.find((o) => o.value === chosen)!;
  return { el: el as unknown as HTMLSelectElement, options, chosen: () => current?.value ?? null };
}

describe("the fill step putting a choice back", () => {
  const base = { kind: "select" as const, origins: [SITE], name: "profile" };

  it("goes back to the very option it had before, when the page moved the chosen one first", () => {
    const s = select("client");
    expect(step(s.el, { ...base, op: "a", mode: "select", value: "staff" })).toEqual({ wrote: true });
    s.options.reverse(); // the chosen option now has the earlier one's place
    expect(step(s.el, { ...base, op: "a", mode: "clear", maybe: true })).toEqual({ empty: true });
    expect(s.chosen()).toBe("client");
  });

  it("goes back to no option when none was chosen before", () => {
    const s = select(null);
    step(s.el, { ...base, op: "b", mode: "select", value: "staff" });
    expect(step(s.el, { ...base, op: "b", mode: "clear" })).toEqual({ empty: true });
    expect(s.chosen()).toBe(null);
  });

  it("leaves a select that takes several options now as the page has it", () => {
    const s = select("client");
    step(s.el, { ...base, op: "m", mode: "select", value: "staff" });
    (s.el as { multiple: boolean }).multiple = true;
    expect(step(s.el, { ...base, op: "m", mode: "clear" }).reason).toBe(
      "the profile field takes several options now, so its choice was not put back",
    );
    expect(s.chosen()).toBe("staff");
  });

  it("does not call a choice put back when the option before is gone or not known", () => {
    const s = select("client");
    step(s.el, { ...base, op: "c", mode: "select", value: "staff" });
    s.options.splice(0, 1);
    expect(step(s.el, { ...base, op: "c", mode: "clear" }).reason).toBe(
      "the option the profile field had before is gone",
    );
    expect(s.chosen()).toBe("staff");
    // Another write's record holds nothing of this one's.
    expect(step(s.el, { ...base, op: "d", mode: "clear" }).reason).toBe(
      "the option the profile field had before is not known",
    );
  });
});
