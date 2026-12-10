import { describe, expect, it } from "vitest";
import { compactSnapshot } from "../src/snapshot-compact.js";

// A styled radio group: the native input is hidden from pointer events, so the snapshot gives the
// radio no ref, and the clickable wrapper around it is the only element an action can target.
const STYLED_RADIOS = `- main [ref=e1]:
  - heading "Payment" [level=2] [ref=e2]
  - group [ref=e3]:
    - generic [ref=e4]:
      - radio "Monthly"
      - text: Monthly
    - generic [ref=e5]:
      - radio "Yearly" [checked]
      - text: Yearly
  - button "Continue" [ref=e6]`;

describe("compactSnapshot", () => {
  it("keeps the ref of a wrapper whose interactive child has none", () => {
    const out = compactSnapshot(STYLED_RADIOS);
    expect(out).toMatch(/generic \[ref=e4\]:\n\s+- radio "Monthly"/);
    expect(out).toMatch(/generic \[ref=e5\]:\n\s+- radio "Yearly" \[checked\]/);
    expect(out).toContain('button "Continue" [ref=e6]');
  });

  it("still unwraps a nameless wrapper when its control has a ref of its own", () => {
    const out = compactSnapshot(`- main [ref=e1]:
  - generic [ref=e2]:
    - radio "Monthly" [ref=e3]
  - generic [ref=e4]:
    - text: Plain text`);
    expect(out).not.toContain("e2");
    expect(out).toContain('radio "Monthly" [ref=e3]');
    expect(out).not.toContain("e4");
  });
});
