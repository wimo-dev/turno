import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Flow,
  describeStep,
  fillParams,
  flowPath,
  flowFormat,
  flowProblems,
  flowsDir,
  flowsWritten,
  listFlows,
  readFlow,
  removeFlow,
  resolveParams,
  rotateAutoFlows,
  writeFlow,
  writeFlowLater,
} from "../src/flows.js";
import { addIdentity, removeIdentity } from "../src/identities.js";
import { type Sandbox, sandbox, expectMode } from "./helpers/sandbox.js";
import { dropWrites, flushWritesNow, writeLater, writesSettled } from "../src/write-queue.js";

/** Flow files: format, parameters, storage per identity. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

function flow(name: string, over: Partial<Flow> = {}): Flow {
  return {
    version: 1,
    name,
    identity: "work",
    created: "2026-11-18T10:00:00.000Z",
    updated: "2026-11-18T10:00:00.000Z",
    params: [
      { name: "email", sensitive: false, default: "alice@example.com" },
      { name: "password", sensitive: true },
    ],
    steps: [
      { tool: "browser_navigate", args: { url: "https://example.com/login" } },
      {
        tool: "browser_type",
        args: { text: { $param: "email" } },
        targets: {
          target: {
            description: "Email",
            locators: [{ kind: "role", selector: 'internal:role=textbox[name="Email"s]' }],
          },
        },
      },
      {
        tool: "browser_type",
        args: { text: { $param: "password" }, submit: true },
        targets: { target: { locators: [{ kind: "css", selector: "css=#pw" }] } },
      },
    ],
    ...over,
  };
}

describe("flow files", () => {
  it("live per identity under the data folder, mode 600, and read back as written", () => {
    const file = writeFlow("work", flow("sign-in"), sb.env);
    expect(file).toBe(join(sb.home, ".local", "share", "turno", "browser", "flows", "work", "sign-in.json"));
    expectMode(file, 0o600);
    expectMode(flowsDir("work", sb.env), 0o700);
    expect(readFlow("work", "sign-in", sb.env)).toEqual(flow("sign-in"));
  });

  it("refuses a sensitive parameter with a stored value, a parameter no step lists, and bad names", () => {
    const leaky = flow("x", { params: [{ name: "password", sensitive: true, default: "hunter22" }] });
    expect(flowProblems(leaky).join("; ")).toMatch(/sensitive and must not keep a default/);
    expect(() => writeFlow("work", leaky, sb.env)).toThrow(/must not keep a default/);
    expect(existsSync(flowPath("work", "x", sb.env))).toBe(false);
    expect(flowProblems(flow("y", { params: [] })).join("; ")).toMatch(
      /uses parameter "email", which params does not list/,
    );
    expect(() => flowPath("work", "../escape", sb.env)).toThrow(/invalid flow name/);
    expect(flowProblems({ ...flow("z"), version: 9 })).toEqual([
      "is format 9, from a newer turno-browser (this one reads 4); update it",
    ]);
    const z = flow("z");
    const marked = { ...z, steps: z.steps.map((step) => ({ ...step, signInSubmit: "yes" })) };
    expect(flowProblems(marked).join("; ")).toMatch(/steps\[0\]\.signInSubmit must be true/);
  });

  it("is written in format 3 with a passkey sign-in, which turno-browser 0.14.5 would replay with the password", () => {
    const login = (method?: string) => ({
      tool: "browser_login",
      args: { site: "shop", ...(method ? { method } : {}) },
    });
    const submit = { tool: "browser_click", args: {}, signInSubmit: true as const };
    expect(flowFormat(flow("a").steps)).toBe(1);
    expect(flowFormat([login("password")])).toBe(1);
    expect(flowFormat([login(), submit])).toBe(2);
    expect(flowFormat([login("passkey")])).toBe(3);
    expect(flowFormat([login("passkey"), login("password"), submit])).toBe(3);
    for (const version of [1, 2, 3]) expect(flowProblems(flow("v", { version }))).toEqual([]);
  });

  it("says which flows exist when one is missing, and lists them newest first", () => {
    writeFlow("work", flow("older", { updated: "2026-11-17T00:00:00.000Z" }), sb.env);
    writeFlow("work", flow("newer", { updated: "2026-11-18T12:00:00.000Z", description: "Sign in" }), sb.env);
    writeFileSync(join(flowsDir("work", sb.env), "broken.json"), "{");
    expect(() => readFlow("work", "nope", sb.env)).toThrow(/has no flow "nope" \(saved: newer, older\)/);
    const list = listFlows("work", sb.env);
    expect(list.map((f) => f.name)).toEqual(["newer", "older"]);
    expect(list[0]).toMatchObject({
      description: "Sign in",
      steps: 3,
      start: "https://example.com/login",
      auto: false,
      params: [
        { name: "email", sensitive: false, hasDefault: true },
        { name: "password", sensitive: true, hasDefault: false },
      ],
    });
    expect(removeFlow("work", "older", sb.env)).toBe(true);
    expect(removeFlow("work", "older", sb.env)).toBe(false);
  });

  it("keeps the newest auto flows only, and leaves named ones", () => {
    for (let i = 0; i < 4; i++) {
      const file = writeFlow("work", flow(`auto-2026111${i}`), sb.env);
      utimesSync(file, 1_000 + i, 1_000 + i);
    }
    writeFlow("work", flow("named"), sb.env);
    expect(rotateAutoFlows("work", 2, sb.env)).toBe(2);
    expect(
      listFlows("work", sb.env)
        .map((f) => f.name)
        .sort(),
    ).toEqual(["auto-20261112", "auto-20261113", "named"]);
  });

  it("go with the identity", () => {
    addIdentity("work", sb.env);
    writeFlow("work", flow("sign-in"), sb.env);
    removeIdentity("work", sb.env);
    expect(existsSync(flowsDir("work", sb.env))).toBe(false);
  });
});

describe("parameters", () => {
  it("resolves a fixed expectation and restricts it to a single wait condition", () => {
    const expected = flow("assertion", {
      version: 4,
      params: [{ name: "outcome", sensitive: false, expected: "Ready" }],
      steps: [{ tool: "browser_wait_for", args: { text: { $param: "outcome" } } }],
    });
    expect(flowProblems(expected)).toEqual([]);
    expect(resolveParams(expected)).toMatchObject({ values: { outcome: "Ready" }, missing: [] });
    expect(resolveParams(expected, { outcome: "Different" }).values).toEqual({ outcome: "Ready" });
    expect(flowProblems({ ...expected, version: 3 }).join(" ")).toContain("format 4");
    expect(
      flowProblems({
        ...expected,
        steps: [{ tool: "browser_type", args: { text: { $param: "outcome" } } }],
      }).join(" "),
    ).toContain("wait condition");
    expect(
      flowProblems({
        ...expected,
        steps: [{ tool: "browser_wait_for", args: { text: { $param: "outcome" }, textGone: "Loading" } }],
      }).join(" "),
    ).toContain("wait condition");
    expect(
      flowProblems({
        ...expected,
        params: [{ name: "outcome", sensitive: true, expected: "Ready" }],
      }).join(" "),
    ).toContain("sensitive");
  });

  it("fills given values over defaults, and names what is missing or unknown", () => {
    const f = flow("p");
    expect(resolveParams(f, { password: "s3cret!", email: "bob@example.com" })).toEqual({
      values: { email: "bob@example.com", password: "s3cret!" },
      missing: [],
      unknown: [],
    });
    const r = resolveParams(f, { colour: "blue" });
    expect(r.missing.map((p) => p.name)).toEqual(["password"]);
    expect(r.unknown).toEqual(["colour"]);
    expect(fillParams(f.steps[1]!.args, { email: "a@b.c" })).toEqual({ text: "a@b.c" });
  });

  it("describes a step without its values", () => {
    expect(describeStep(flow("d").steps[1]!)).toBe("browser_type Email with {email}");
    expect(describeStep({ tool: "browser_login", args: { site: "mail" } })).toBe('browser_login site "mail"');
  });
});

describe("writes after the result", () => {
  it("logs a write that fails, and still lands the next write of the file", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      logged.push(String(chunk));
      return true;
    });
    try {
      const blocker = join(sb.home, "not-a-dir");
      writeFileSync(blocker, "");
      const file = join(blocker, "cache.json");
      writeLater(file, "first\n");
      await writesSettled();
      expect(logged.join("")).toContain(file);
      rmSync(blocker);
      writeLater(file, "second\n");
      writeLater(file, "third\n");
      await writesSettled();
      expect(readFileSync(file, "utf8")).toBe("third\n");
      expectMode(file, 0o600);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("writes after the result, queued behind one another", () => {
  it("collapses the writes asked for while one is under way into one with the latest text", async () => {
    const file = join(sb.home, "queue", "cache.json");
    const seen: string[] = [];
    const tidy = (n: string) => () => seen.push(`${n}: ${readFileSync(file, "utf8")}`);
    writeLater(file, "1\n", tidy("1"));
    // The first write is under way: the next two wait behind it, as one.
    await Promise.resolve();
    writeLater(file, "2\n", tidy("2"));
    writeLater(file, "3\n", tidy("3"));
    await writesSettled();
    expect(seen).toEqual(["1: 1\n", "2: 3\n", "3: 3\n"]);
  });

  it("writes what has not landed at once when the process exits, but not a write dropped before", async () => {
    const kept = join(sb.home, "exit", "kept.json");
    const dropped = join(sb.home, "exit", "dropped.json");
    writeLater(kept, "kept\n");
    writeLater(dropped, "dropped\n");
    dropWrites(dropped);
    // What the exit handler runs: nothing of the queue has landed yet.
    flushWritesNow();
    expect(readFileSync(kept, "utf8")).toBe("kept\n");
    expectMode(kept, 0o600);
    expect(existsSync(dropped)).toBe(false);
    await writesSettled();
    expect(readFileSync(kept, "utf8")).toBe("kept\n");
    expect(existsSync(dropped)).toBe(false);
  });

  it("leaves no folder behind when the files under it are removed while a write makes it", async () => {
    const dir = join(sb.home, "flows-of-gone");
    writeLater(join(dir, "auto-1.json"), "{}\n");
    // The removal comes while the write's folder is being made.
    await Promise.resolve();
    dropWrites(dir);
    rmSync(dir, { recursive: true, force: true });
    await writesSettled();
    expect(existsSync(dir)).toBe(false);
  });
});

describe("a flow written after the result", () => {
  it("is read once its pending write lands, and a removal is never written back", async () => {
    writeFlow("work", flow("auto-1"), sb.env);
    writeFlowLater("work", flow("auto-1", { description: "two steps" }), sb.env);
    await flowsWritten("work", sb.env, "auto-1");
    expect(readFlow("work", "auto-1", sb.env).description).toBe("two steps");
    writeFlowLater("work", flow("auto-1", { description: "three steps" }), sb.env);
    expect(removeFlow("work", "auto-1", sb.env)).toBe(true);
    await writesSettled();
    expect(existsSync(flowPath("work", "auto-1", sb.env))).toBe(false);
  });
});
