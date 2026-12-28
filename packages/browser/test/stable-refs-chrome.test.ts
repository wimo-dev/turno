import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chromeUnavailable } from "./helpers/chrome.js";

/**
 * The stable-refs patch in a real Google Chrome: a page read ten times while it inserts, removes,
 * reorders and renames elements (in the page, in an open shadow root and in a frame from another
 * site), the same probe with the driver as shipped and with the patch. Needs dist (pnpm build).
 */

const pkg = fileURLToPath(new URL("..", import.meta.url));
const probe = join(pkg, "test", "fixtures", "stable-refs-probe.mjs");
const reason = chromeUnavailable();

type Find = { ref: string; found: number; clicked: boolean };
type ProbeOutput = {
  patch: { id: string; applied: boolean }[];
  reads: Record<string, string>[];
  allRefs: Record<string, string>;
  removed: { name: string; ref: string; count: number; resolves: boolean }[];
  finds: Record<string, Find>;
  roleChange: { before: string; after: string; oldCount: number; oldResolves: boolean };
  sizes: { kind: string; chars: number }[];
  adopted: { ref: string; count: number; resolves: boolean };
  navigation: { earlier: number; afterPartial: number; shared: number; afterFull: number };
  reload: { shared: number; afterFull: number };
  frameNavigation: { samePrefix: boolean; before: number; after: number; shared: number; afterFull: number };
  overlap: {
    rounds: number;
    snapshots: number;
    failed: number;
    conflicts: number;
    spanned: number;
    refs: number;
    earlierFound: number;
  };
};

function run(patched: boolean): ProbeOutput {
  // A HOME and XDG folders of its own, for what Chrome writes there (profile, font cache, NSS).
  const home = mkdtempSync(join(tmpdir(), "turno-stable-refs-home-"));
  try {
    const out = execFileSync(process.execPath, [probe, join(pkg, "dist")], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        PROBE_PATCHED: patched ? "1" : "0",
      },
      encoding: "utf8",
      timeout: 180_000,
    });
    return JSON.parse(out) as ProbeOutput;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The refs one element had over the reads, by the name it had before " (n)". */
function refsOf(reads: Record<string, string>[], family: string): string[] {
  return reads.map((read) => Object.entries(read).find(([name]) => name.split(" (")[0] === family)?.[1] ?? "");
}

/** Every ref the reads gave, with the elements (names without " (n)") it was given to. */
function owners(reads: Record<string, string>[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const read of reads)
    for (const [name, ref] of Object.entries(read)) {
      const set = out.get(ref) ?? new Set<string>();
      set.add(name.split(" (")[0]!);
      out.set(ref, set);
    }
  return out;
}

describe.skipIf(reason !== undefined)(reason ? `stable refs (skipped: ${reason})` : "stable refs", () => {
  const shipped = run(false);
  const patched = run(true);

  it("loads the patch only when asked", () => {
    expect(shipped.patch).toEqual([]);
    expect(patched.patch).toEqual([{ id: "stable-refs", applied: true }]);
    expect(patched.reads).toHaveLength(11);
  });

  it("keeps each element's ref over ten reads, through renames, in a shadow root and in a frame", () => {
    for (const family of ["Alpha", "Gamma", "Cart", "Shadow", "Frame"]) {
      const refs = refsOf(patched.reads, family);
      expect(
        refs.every((r) => r !== "" && r === refs[0]),
        `${family}: ${refs.join(" ")}`,
      ).toBe(true);
    }
    expect(refsOf(patched.reads, "Frame")[0]).toMatch(/^f\d+e\d+$/);
    // As shipped, an element that is renamed gets a new ref each time; one that is not keeps it.
    expect(new Set(refsOf(shipped.reads, "Cart")).size).toBe(11);
    expect(new Set(refsOf(shipped.reads, "Alpha")).size).toBe(1);
  });

  it("gives every new element a ref no other element had", () => {
    for (const out of [shipped, patched]) {
      for (const [ref, names] of owners(out.reads)) expect([...names], ref).toHaveLength(1);
      const added = Array.from({ length: 10 }, (_, i) => out.reads[i + 1]![`New ${i + 1}`]!);
      expect(new Set(added).size).toBe(10);
    }
  });

  it("finds nothing by the ref of a removed element, as before", () => {
    for (const out of [shipped, patched]) {
      expect(out.removed).toHaveLength(9);
      for (const r of out.removed) expect(r, r.name).toMatchObject({ count: 0, resolves: false });
    }
  });

  it("clicks the same element by its first ref after ten reads and a read of part of the page and of the frame", () => {
    for (const name of ["Cart (0)", "Alpha", "Shadow (0)", "Frame (0)"])
      expect(patched.finds[name], name).toMatchObject({ found: 1, clicked: true });
    // As shipped, the first ref of a renamed element finds nothing.
    for (const name of ["Cart (0)", "Shadow (0)", "Frame (0)"])
      expect(shipped.finds[name], name).toMatchObject({ found: 0, clicked: false });
  });

  it("gives a new ref when the role changes, and the old one finds nothing", () => {
    for (const out of [shipped, patched]) {
      expect(out.roleChange.after).not.toBe(out.roleChange.before);
      expect(out.roleChange).toMatchObject({ oldCount: 0, oldResolves: false });
    }
  });

  it("sends smaller changes after a rename, never larger", () => {
    expect(patched.sizes).toHaveLength(5);
    patched.sizes.forEach((size, i) => {
      expect(size.kind).toBe("changes");
      expect(size.chars).toBeLessThan(shipped.sizes[i]!.chars);
    });
  });

  it("finds nothing by the ref of an element moved into another document, with no snapshot between", () => {
    // As shipped, the last snapshot still hands out the element, now in the frame's document.
    expect(shipped.adopted).toMatchObject({ count: 1, resolves: true });
    expect(patched.adopted).toMatchObject({ count: 0, resolves: false });
  });

  it("never lets a ref of an earlier document reach an element of a later one in the same frame", () => {
    for (const out of [shipped, patched]) {
      expect(out.navigation.earlier).toBeGreaterThan(20);
      expect(out.navigation).toMatchObject({ afterPartial: 0, shared: 0, afterFull: 0 });
      expect(out.reload).toMatchObject({ shared: 0, afterFull: 0 });
      expect(out.frameNavigation.samePrefix).toBe(true);
      expect(out.frameNavigation.before).toBeGreaterThan(0);
    }
    // A frame that navigates keeps its prefix: as shipped its new document numbers from e1 again,
    // and the earlier document's refs find the new document's elements.
    expect(shipped.frameNavigation.shared).toBeGreaterThan(0);
    expect(shipped.frameNavigation.afterFull).toBeGreaterThan(0);
    expect(patched.frameNavigation).toMatchObject({ shared: 0, afterFull: 0 });
  });

  it("never gives one ref to two buttons when snapshots overlap while a frame navigates", () => {
    for (const out of [shipped, patched]) {
      expect(out.overlap.snapshots).toBe(90);
      // Most snapshots began in one document of the frame and read the next one.
      expect(out.overlap.spanned).toBeGreaterThan(10);
      expect(out.overlap.earlierFound).toBe(0);
    }
    // As shipped, every document of the frame numbers from e1 again.
    expect(shipped.overlap.conflicts).toBeGreaterThan(0);
    expect(patched.overlap.conflicts).toBe(0);
    expect(patched.overlap.refs).toBe(4 * patched.overlap.rounds);
  });
});
