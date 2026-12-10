import { describe, expect, it } from "vitest";
import { type SnapNode, parseSnapshot, renderSnapshot } from "../src/snapshot-compact.js";
import { snapshotDelta } from "../src/snapshot-delta.js";
import { applyDelta } from "./helpers/apply-delta.js";

/**
 * The delta by ref on forms: a value, a state or a message that changes is a few lines, not the
 * container the form sits in, and applying the delta to the page the reader holds gives the new
 * page exactly.
 */

const FORM = (fields: number, values: Record<number, string> = {}, status = "0 answered", extra = "") =>
  [
    "- main [ref=e1]:",
    '  - heading "Request a quote" [level=1] [ref=e2]',
    `  - status: ${status}`,
    "  - group:",
    ...Array.from({ length: fields }, (_, i) => [
      `    - textbox "Question ${i + 1}" [ref=e${10 + i}]${values[i] ? `: ${values[i]}` : ""}`,
      ...(extra && i === 3 ? [`    - text: ${extra}`] : []),
    ]).flat(),
    '  - checkbox "I confirm" [ref=e8]',
    '  - button "Get quote" [ref=e9]',
  ].join("\n");

function delta(before: string, after: string): string {
  const d = snapshotDelta(before, after);
  expect(d).toBeDefined();
  expect(applyDelta(before, d!.text)).toBe(after);
  return d!.text;
}

describe("snapshotDelta on forms", () => {
  it("sends a typed value as the field's line alone", () => {
    const before = FORM(20);
    const after = FORM(20, { 4: "answer 5" });
    expect(delta(before, after)).toBe('# Changed or added:\n- textbox "Question 5" [ref=e14]: answer 5');
  });

  it("sends a status line that changes in the form's container as a few lines, not every field", () => {
    const before = FORM(20, { 0: "a" }, "1 answered");
    const after = FORM(20, { 0: "a", 1: "b" }, "2 answered");
    const text = delta(before, after);
    expect(text).toContain("  - status: 2 answered");
    expect(text).toContain('- textbox "Question 2" [ref=e11]: b');
    expect(text).toMatch(/- unchanged \[children=\d+-\d+\]/);
    expect(text).not.toContain("Question 7");
    expect(text.length).toBeLessThan(after.length / 3);
  });

  it("goes down into a container without a ref to an error message that shows", () => {
    const before = FORM(20);
    const after = FORM(20, { 3: "ab" }, "0 answered", "Too short");
    const text = delta(before, after);
    expect(text).toContain("    - text: Too short");
    expect(text).not.toContain("Question 12");
    expect(text.length).toBeLessThan(after.length / 4);
  });

  it("keeps a container's content when only its own line changed", () => {
    const before = '- combobox "Plan" [ref=e3]:\n  - option "Free" [selected]\n  - option "Team"';
    const after = '- combobox "Plan" [active] [ref=e3]:\n  - option "Free" [selected]\n  - option "Team"';
    expect(delta(before, after)).toBe('# Changed or added:\n- combobox "Plan" [active] [ref=e3]');
  });

  it("changes the page's top level in place, and lists what is gone", () => {
    const before = [
      "- generic [active]:",
      '  - heading "Settings" [level=1] [ref=e2]',
      "  - status: 0 changes",
      ...Array.from({ length: 8 }, (_, i) => `  - button "Toggle ${i + 1}" [ref=e${4 + i}]`),
      '- button "Close" [ref=e30]',
    ].join("\n");
    const after = before
      .replace("generic [active]:", "generic:")
      .replace("status: 0 changes", "status: 1 changes")
      .replace('button "Toggle 1" [ref=e4]', 'button "Toggle 1" [active] [ref=e4]')
      .replace('\n- button "Close" [ref=e30]', "");
    const text = delta(before, after);
    expect(text).toContain("# The page's top level:");
    expect(text).toContain('# Removed:\n- button "Close" [ref=e30]');
    expect(text).not.toContain("Toggle 6");
  });

  it("answers with the whole page for an element that lost all its content", () => {
    const before = '- list [ref=e3]:\n  - listitem: One\n  - listitem: Two\n- button "Go" [ref=e4]';
    const after = '- list [ref=e3]\n- button "Go" [ref=e4]';
    expect(delta(before, after)).toBe(`# The whole page:\n${after}`);
  });

  it("rebuilds the page exactly after random changes", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    let nextRef = 100;
    const leaf = (): SnapNode =>
      parseSnapshot(
        rand(2)
          ? `- textbox "Field ${rand(9)}" [ref=e${nextRef++}]${rand(2) ? `: v${rand(9)}` : ""}`
          : `- text: note ${rand(5)}`,
      )[0]!;
    const tree = (depth: number): SnapNode[] =>
      Array.from({ length: 1 + rand(5) }, () => {
        if (depth > 2 || rand(3) === 0) return leaf();
        const node = parseSnapshot(rand(2) ? `- group "G${rand(3)}" [ref=e${nextRef++}]:` : `- generic:`)[0]!;
        node.children = tree(depth + 1);
        return node;
      });
    const mutate = (nodes: SnapNode[]) => {
      for (let k = 0; k < 3; k++) {
        const all: SnapNode[][] = [];
        const walk = (list: SnapNode[]) => {
          all.push(list);
          for (const n of list) walk(n.children);
        };
        walk(nodes);
        const list = all[rand(all.length)]!;
        const op = rand(5);
        if (op === 0 && list.length) list.splice(rand(list.length), 1);
        else if (op === 1) list.splice(rand(list.length + 1), 0, leaf());
        else if (op === 2 && list.length) {
          const n = list[rand(list.length)]!;
          if (!n.children.length)
            list[list.indexOf(n)] = parseSnapshot(`- ${n.raw.replace(/: .*$/, "")}: changed ${rand(9)}`)[0]!;
        } else if (op === 3 && list.length > 1) list.reverse();
        else if (list.length) {
          // A state that moves: the focus on or off an element, with a ref or without one.
          const n = list[rand(list.length)]!;
          n.attrs = n.attrs.includes("[active]") ? n.attrs.filter((a) => a !== "[active]") : ["[active]", ...n.attrs];
        }
      }
    };
    for (let round = 0; round < Number(process.env.DELTA_ROUNDS ?? 400); round++) {
      const roots = tree(0);
      const before = renderSnapshot(roots);
      mutate(roots);
      const after = renderSnapshot(parseSnapshot(renderSnapshot(roots)));
      const d = snapshotDelta(before, after);
      if (!d) {
        expect(after).toBe(before);
        continue;
      }
      expect(applyDelta(before, d.text), `${before}\n---\n${after}\n---\n${d.text}`).toBe(after);
    }
  });
});
