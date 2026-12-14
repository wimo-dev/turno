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

  // A native select's options have no refs. Each is one of the select's choices, whatever its
  // name says: one inside a word of it, one that is a whole word of it, one that shows a state.
  it("keeps every option of a select, even when the select's name holds its text", () => {
    const out = compactSnapshot(`- combobox "Vehicle class" [ref=e11]:
  - option "Choose..."
  - option "A" [selected]
  - option "B"
  - option "C"
- combobox "Seats (max. 5)" [ref=e20]:
  - option "2" [selected]
  - option "5"
- combobox "Plan Basic or Plus" [ref=e30]:
  - option "Plus"
  - option "Basic" [disabled]`);
    expect(out).toContain('option "A" [selected]');
    expect(out).toContain('option "C"');
    expect(out).toContain('option "2" [selected]');
    expect(out).toContain('option "5"');
    expect(out).toContain('option "Plus"');
    expect(out).toContain('option "Basic" [disabled]');
  });

  it("keeps a control without a ref that shows a state, even when it repeats its parent's name", () => {
    const out = compactSnapshot(`- group "Terms" [ref=e1] [cursor=pointer]:
  - checkbox "Terms" [checked]
- group "Details" [ref=e2] [cursor=pointer]:
  - button "Details" [expanded]
- group "Name" [ref=e3] [cursor=pointer]:
  - textbox "Name": Ana`);
    expect(out).toContain('checkbox "Terms" [checked]');
    expect(out).toContain('button "Details" [expanded]');
    expect(out).toContain('textbox "Name": Ana');
  });

  it("still drops text inside a control that only repeats words of its name", () => {
    const out = compactSnapshot(`- button "Save changes" [ref=e1]:
  - img "Save"
  - text: Save changes
- link "Download the report" [ref=e2]:
  - text: report`);
    expect(out).toBe(`- button "Save changes" [ref=e1]
- link "Download the report" [ref=e2]`);
  });
});
