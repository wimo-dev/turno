import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyDriverPatches, DRIVER_FILE } from "../src/driver-patches/format.js";
import { HELPERS, IMPLICIT_ROLES_BY_TAG, ROLE_PREFILTER } from "../src/driver-patches/role-prefilter.js";

const here = dirname(fileURLToPath(import.meta.url));
const requireFromPackage = createRequire(join(here, "..", "package.json"));
const driverPath = realpathSync(requireFromPackage.resolve(`${DRIVER_FILE.package}/lib/coreBundle`));

/** The injected script: the single-quoted string literal that holds queryRole(). */
function injectedScript(bundle: string): string {
  const at = bundle.indexOf("function queryRole(");
  const start = bundle.lastIndexOf("= '", at) + 2;
  let end = start + 1;
  while (bundle[end] !== "'") end += bundle[end] === "\\" ? 2 : 1;
  return new Function(`return ${bundle.slice(start, end + 1)};`)() as string;
}

/** A literal object's entries, as its source text, keyed by their quoted names. */
function entries(source: string, declaration: string): Map<string, string> {
  const start = source.indexOf(declaration);
  const body = source.slice(start + declaration.length, source.indexOf("\n};", start));
  const out = new Map<string, string>();
  for (const part of body.split(/\n {2}"/).slice(1)) {
    const name = part.slice(0, part.indexOf('"'));
    out.set(name, part.slice(name.length + 1));
  }
  return out;
}

describe("the role-prefilter patch", () => {
  const bundle = readFileSync(driverPath, "utf8");
  const plain = injectedScript(bundle);

  it("leaves an injected script that still parses, with its checks in queryRole", () => {
    const out = applyDriverPatches(bundle, [ROLE_PREFILTER]);
    expect(out.outcomes).toEqual([{ id: "role-prefilter", applied: true }]);
    const patched = injectedScript(out.source);
    expect(() => new Function(patched)).not.toThrow();
    for (const call of [
      "turnoNameCharacters(element",
      "turnoTags.has(elementSafeTagName(element))",
      "turnoUtilityWorld:",
    ])
      expect(patched).toContain(call);
    expect(patched.length).toBeGreaterThan(plain.length);
  });

  it("knows each tag's roles as the pinned version gives them", () => {
    const roles = entries(plain, "var kImplicitRoleByTagName = {");
    expect([...roles.keys()].sort()).toEqual(Object.keys(IMPLICIT_ROLES_BY_TAG).sort());
    const valid = new Set(
      JSON.parse(
        plain.slice(
          plain.indexOf("var validRoles = [") + 17,
          plain.indexOf("];", plain.indexOf("var validRoles = [")) + 1,
        ),
      ) as string[],
    );
    const inputTypes = entries(plain, "var inputTypeToRole = {");
    for (const [tag, body] of roles) {
      // The strings an entry returns, not the ones it compares with.
      const quoted = [...body.matchAll(/(?:=>|return|\?|:|\|\|)\s*"([a-z]+)"/g)]
        .map((m) => m[1]!)
        .filter((s) => valid.has(s));
      const expected = new Set(quoted);
      if (tag === "INPUT")
        for (const v of inputTypes.values())
          expected.add(
            JSON.parse(
              v
                .slice(v.indexOf(":") + 1)
                .replace(/,$/, "")
                .trim(),
            ) as string,
          );
      expect(new Set(IMPLICIT_ROLES_BY_TAG[tag]), tag).toEqual(expected);
    }
  });

  // The helpers that need no page, run here as the page runs them.
  const h = new Function(
    `${HELPERS}; return { turnoNameNeedle, turnoContentKey, turnoSplitSelectors, turnoTagsWithRole };`,
  )() as {
    turnoNameNeedle: (
      name: unknown,
      caseSensitive: boolean,
    ) => { characters: string; fold: (t: string) => string } | undefined;
    turnoContentKey: (selector: string) => unknown;
    turnoSplitSelectors: (text: string) => string[];
    turnoTagsWithRole: (role: string) => Set<string> | undefined;
  };

  it("folds a name as the comparison does, and takes no regular expression it cannot read as text", () => {
    const needle = (name: unknown, exact: boolean) => h.turnoNameNeedle(name, exact)?.characters;
    expect(needle(" Save\u00ad  file ", true)).toBe("Savefile");
    expect(needle("straße", false)).toBe("STRASSE");
    expect(needle(/Save\.file/, true)).toBe("Save.file");
    expect(needle(/save/i, true)).toBe("SAVE");
    // Its upper case is an ASCII letter, which the canonicalization of the i flag does not take.
    expect(needle(/ſ/i, true)).toBe("ſ");
    for (const re of [/Sa.e/, /^Save$/, /a|b/, /\d/, /x/u, /x/g, /x/y])
      expect(needle(re, true), String(re)).toBeUndefined();
    expect(needle(/save/i, false)).toBeUndefined();
    expect(needle("   ", true)).toBeUndefined();
    expect(needle("\ud83d\ude00", true)).toBeUndefined();
    const fold = h.turnoNameNeedle("save file", false)!.fold;
    expect(fold("Save\n FILE")).toBe("SAVEFILE");
  });

  it("reads which elements a rule can give pseudo-element content", () => {
    expect(h.turnoContentKey(".icon::before")).toEqual({ kind: "classes", name: "icon" });
    expect(h.turnoContentKey("a.icon:hover:after")).toEqual({ kind: "classes", name: "icon" });
    expect(h.turnoContentKey("nav > #main.x::after")).toEqual({ kind: "ids", name: "main" });
    expect(h.turnoContentKey("ul li::before")).toEqual({ kind: "tags", name: "li" });
    expect(h.turnoContentKey(".before\\:content-\\[\\'x\\'\\]::before")).toEqual({
      kind: "classes",
      name: "before:content-['x']",
    });
    expect(h.turnoContentKey(".\\31 0::before")).toEqual({ kind: "classes", name: "10" });
    expect(h.turnoContentKey(".a:not(.b)::before")).toEqual({ kind: "classes", name: "a" });
    expect(h.turnoContentKey("li::marker")).toEqual({ ignore: true });
    expect(h.turnoContentKey("::placeholder")).toEqual({ ignore: true });
    expect(h.turnoContentKey(".a")).toEqual({ own: true });
    for (const s of [
      "::before",
      "*::after",
      "[data-x]::before",
      ":host::before",
      ":host(.a)::before",
      "x-a::part(p)::before",
      "svg|a::before",
      "::slotted(*)::before",
      ":is(.a)::before",
    ])
      expect(h.turnoContentKey(s), s).toBeUndefined();
    expect(h.turnoSplitSelectors('a::before, b:is(.c, .d)::after, [x=","]::before')).toEqual([
      "a::before",
      " b:is(.c, .d)::after",
      ' [x=","]::before',
    ]);
  });

  it("asks every element for a presentation role, and only the tags that give it for another", () => {
    expect(h.turnoTagsWithRole("presentation")).toBeUndefined();
    expect(h.turnoTagsWithRole("none")).toBeUndefined();
    expect([...h.turnoTagsWithRole("heading")!].sort()).toEqual(["H1", "H2", "H3", "H4", "H5", "H6"]);
    expect(h.turnoTagsWithRole("tab")!.size).toBe(0);
  });
});
