import { describe, expect, it } from "vitest";
import { FEATURE_NAMES } from "../src/policy.js";
import { Redactor } from "../src/redact.js";
import {
  LINE_OPTIONS,
  type LineOption,
  lineWarning,
  literalSecretsWarning,
  MAIN_WORLD_SIGNALS,
  namedSites,
  plaintextExportWarning,
  RECORD_OPTIONS,
  type RecordOption,
  RISK_POLICY_FEATURES,
  type RiskState,
  recordWarning,
  riskLevel,
  riskOptionProblems,
  riskOptionStates,
  RUN_WARNINGS,
  type VaultSite,
} from "../src/risk-options.js";
import { SENSITIVE_MARK } from "../src/sensitive.js";
import { maskCookieText, maskStorageValue } from "../src/storage-mask.js";

const AT = "2026-12-27T09:10:00.000Z";
const VAULT: VaultSite[] = [
  { key: "github", host: "github.com", items: ["password", "totp"] },
  { key: "mail", host: "mail.example.com", items: ["password", "field:pin"] },
];
const rec = (o: RecordOption, extra: Record<string, unknown> = {}) => ({
  allow: AT,
  warning: RECORD_OPTIONS[o].warning,
  from: "terminal",
  ...extra,
});
/** A warning's words, without its line breaks. */
const flat = (text: string) => text.replace(/\s+/g, " ");
const problems = (settings: Record<string, unknown>, engine = "chrome") => {
  const out: string[] = [];
  riskOptionProblems(settings, engine, out);
  return out;
};

describe("records", () => {
  it("accepts each record in its shape", () => {
    expect(
      problems({
        mainWorld: rec("mainWorld", { answered: "yes", named: { signals: [...MAIN_WORLD_SIGNALS] } }),
        chromeLaunch: {
          noSandbox: rec("noSandbox", { named: { vaultSites: { work: 3, others: 5 } } }),
          noSiteIsolation: rec("noSiteIsolation", { answered: "yes", from: "script" }),
          singleRenderer: rec("singleRenderer"),
        },
        secretExposure: {
          echo: rec("echo", { named: namedSites(VAULT) }),
          lengthMask: rec("lengthMask", { named: namedSites(VAULT) }),
          filledPageScripts: rec("filledPageScripts"),
        },
        unredactedCaptions: rec("unredactedCaptions"),
        instantAnimations: true,
        skipStableCheck: true,
      }),
    ).toEqual([]);
  });

  it("refuses a record out of shape, without repeating what the file holds", () => {
    const out = problems({
      mainWorld: { allow: "yesterday hunter2", warning: 0, extra: "hunter2" },
      chromeLaunch: { noSandbox: rec("noSandbox", { answered: "yes" }), wide: rec("noSandbox") },
      secretExposure: { echo: rec("echo", { named: { sites: { github: ["hunter2"] } } }) },
      unredactedCaptions: false,
      instantAnimations: "hunter2",
    });
    expect(out).toEqual([
      "chromeLaunch has a key it does not take: noSandbox, noSiteIsolation, singleRenderer",
      "mainWorld has a key a record does not take: it holds only allow, warning, answered, from and named",
      'mainWorld.allow must be a time in UTC, like "2026-12-27T09:10:00.000Z"',
      "mainWorld.warning must be a whole number from 1",
      "chromeLaunch.noSandbox is answered only in your own terminal, never with --yes",
      'secretExposure.echo.named.sites must map vault site keys to lists of "password", "totp" and "field:<name>"',
      'unredactedCaptions must be a record like { "allow": "<time>", "warning": 1 }, written by turno-browser set <id> --unredacted-captions allow',
      "instantAnimations must be true, or left out",
    ]);
    for (const line of out) expect(line).not.toContain("hunter2");
  });

  it("refuses names the vault and turno-browser would refuse, and times that are not real", () => {
    const bad: Record<string, unknown>[] = [
      { chromeLaunch: { noSandbox: rec("noSandbox", { named: { vaultSites: { "": 1 } } }) } },
      { secretExposure: { echo: rec("echo", { named: { sites: { work: ["field: "] } } }) } },
      { secretExposure: { echo: rec("echo", { named: { sites: { work: ["field:password"] } } }) } },
      { secretExposure: { echo: rec("echo", { named: { sites: { ["a".repeat(64)]: ["password"] } } }) } },
      { mainWorld: rec("mainWorld", { allow: "2025-02-30T09:10:00.000Z" }) },
      { mainWorld: rec("mainWorld", { allow: "2025-02-29T09:10:00.000Z" }) },
      { mainWorld: rec("mainWorld", { allow: "2026-12-27T24:00:00.000Z" }) },
    ];
    for (const settings of bad) expect(problems(settings), JSON.stringify(settings)).toHaveLength(1);
    expect(problems({ mainWorld: rec("mainWorld", { allow: "2024-02-29T09:10:00.000Z" }) })).toEqual([]);
    expect(
      problems({ secretExposure: { echo: rec("echo", { named: { sites: { ["a".repeat(63)]: ["field:pin"] } } }) } }),
    ).toEqual([]);
  });

  it("refuses --yes for the options that take a person at the terminal", () => {
    for (const o of Object.keys(RECORD_OPTIONS) as RecordOption[]) {
      const out = problems(
        o === "mainWorld" || o === "unredactedCaptions"
          ? { [o]: rec(o, { answered: "yes" }) }
          : { [RECORD_OPTIONS[o].path[0]]: { [RECORD_OPTIONS[o].path[1]!]: rec(o, { answered: "yes" }) } },
      );
      expect(out.length === 0, o).toBe(RECORD_OPTIONS[o].yes);
    }
    // Ruling 2: --yes for main world signals, no site isolation and one renderer only.
    expect((Object.keys(RECORD_OPTIONS) as RecordOption[]).filter((o) => RECORD_OPTIONS[o].yes)).toEqual([
      "mainWorld",
      "noSiteIsolation",
      "singleRenderer",
    ]);
  });

  it("refuses an option on an engine it does not go with", () => {
    expect(problems({ mainWorld: rec("mainWorld") }, "attach")).toEqual([
      "main world signals do not go with attach mode: the wrappers would run in your own tabs too",
    ]);
    expect(problems({ chromeLaunch: { singleRenderer: rec("singleRenderer") } }, "camoufox")).toEqual([
      "chrome launch options do not go with the camoufox engine: they are Chrome's switches",
    ]);
    expect(problems({ bloodAccounts: true })).toEqual(['bloodAccounts goes only with "engine": "blood"']);
    expect(problems({ bloodAccounts: true }, "blood")).toEqual([]);
    expect(problems({ skipStableCheck: true }, "lightpanda")).toHaveLength(1);
  });
});

describe("effective state", () => {
  it("is empty when nothing is on", () => {
    const states: RiskState[] = riskOptionStates({});
    expect(states).toEqual([]);
  });

  it("reads the person's records, and where each was given", () => {
    const states = riskOptionStates({
      mainWorld: rec("mainWorld"),
      chromeLaunch: { singleRenderer: rec("singleRenderer", { from: "script", answered: "yes" }) },
      unredactedCaptions: { allow: AT, warning: 1 },
      skipStableCheck: true,
    });
    expect(states).toEqual([
      { option: "mainWorld", on: true, source: "person", at: AT, warning: 1, from: "terminal" },
      { option: "singleRenderer", on: true, source: "person", at: AT, warning: 1, from: "script" },
      { option: "unredactedCaptions", on: true, source: "person", at: AT, warning: 1, from: "outside" },
      { option: "skipStableCheck", on: true, source: "file" },
    ]);
    expect(states.map(riskLevel)).toEqual(["info", "warn", "warn", "info"]);
  });

  it("finds the sandbox and site isolation turned off by a flag, a config file or turno", () => {
    const on = (facts: Parameters<typeof riskOptionStates>[1]) =>
      riskOptionStates({}, facts).map((s) => [s.option, s.source]);
    expect(on({ args: ["--no-sandbox"] })).toEqual([["noSandbox", "flag"]]);
    expect(on({ env: { PLAYWRIGHT_MCP_SANDBOX: "false" } })).toEqual([["noSandbox", "flag"]]);
    expect(on({ config: { browser: { launchOptions: { chromiumSandbox: false } } } })).toEqual([
      ["noSandbox", "config"],
    ]);
    expect(
      on({
        config: {
          browser: { launchOptions: { args: ["--disable-site-isolation-trials", "--renderer-process-limit=1"] } },
        },
      }),
    ).toEqual([
      ["noSiteIsolation", "config"],
      ["singleRenderer", "config"],
    ]);
    expect(on({ turnoNoSandbox: true })).toEqual([["noSandbox", "turno"]]);
    expect(riskOptionStates({}, { args: ["--no-sandbox"] }).map(riskLevel)).toEqual(["warn"]);
    expect(riskOptionStates({}, { turnoNoSandbox: true }).map(riskLevel)).toEqual(["info"]);
  });

  it("resolves the sources as the launch does: flag, then environment, then config", () => {
    const on = (facts: Parameters<typeof riskOptionStates>[1]) =>
      riskOptionStates({}, facts).map((s) => [s.option, s.on, s.source]);
    const config = { browser: { launchOptions: { chromiumSandbox: false } } };
    expect(on({ args: ["--sandbox"], env: { PLAYWRIGHT_MCP_SANDBOX: "false" }, config })).toEqual([]);
    expect(on({ env: { PLAYWRIGHT_MCP_SANDBOX: "true" }, config })).toEqual([]);
    expect(on({ env: { PLAYWRIGHT_MCP_SANDBOX: "false" }, config })).toEqual([["noSandbox", true, "flag"]]);
    expect(on({ args: ["--sandbox"], turnoNoSandbox: true })).toEqual([["noSandbox", true, "turno"]]);
  });

  it("keeps a flag or a config file at warn under a record, with the record's facts", () => {
    const settings = { chromeLaunch: { noSandbox: rec("noSandbox"), singleRenderer: rec("singleRenderer") } };
    const states = riskOptionStates(settings, {
      args: ["--no-sandbox"],
      config: { browser: { launchOptions: { args: ["--renderer-process-limit=1"] } } },
    });
    expect(states).toEqual([
      { option: "noSandbox", on: true, source: "flag", at: AT, warning: 1, from: "terminal" },
      { option: "singleRenderer", on: true, source: "config", at: AT, warning: 1, from: "terminal" },
    ]);
    expect(states.map(riskLevel)).toEqual(["warn", "warn"]);
  });

  it("lets --sandbox keep the sandbox on under a record, and says so", () => {
    for (const env of [{}, { PLAYWRIGHT_MCP_SANDBOX: "false" }]) {
      const [s] = riskOptionStates({ chromeLaunch: { noSandbox: rec("noSandbox") } }, { args: ["--sandbox"], env });
      expect(s).toEqual({
        option: "noSandbox",
        on: false,
        at: AT,
        warning: 1,
        from: "terminal",
        note: "a server flag (--sandbox or PLAYWRIGHT_MCP_SANDBOX) keeps the sandbox on",
      });
    }
  });

  it("counts a record as absent once its warning is newer", () => {
    const [s] = riskOptionStates({ mainWorld: { allow: AT, warning: 0, from: "terminal" } });
    expect(s).toMatchObject({ option: "mainWorld", on: false });
    expect(s!.note).toContain("its warning changed");
  });

  it("counts a secret option's record as absent once the vault gains a site or an item", () => {
    const settings = { secretExposure: { echo: rec("echo", { named: namedSites(VAULT) }) } };
    expect(riskOptionStates(settings, {}, VAULT)[0]).toMatchObject({ on: true, source: "person" });
    const more: VaultSite[] = [...VAULT, { key: "shop", items: ["password"] }];
    expect(riskOptionStates(settings, {}, more)[0]).toMatchObject({
      on: false,
      note: "the vault gained what your allow did not name (shop)",
    });
    const code: VaultSite[] = [VAULT[0]!, { ...VAULT[1]!, items: ["password", "field:pin", "totp"] }];
    expect(riskOptionStates(settings, {}, code)[0]!.note).toContain("(mail)");
    // A site removed is not a reason.
    expect(riskOptionStates(settings, {}, [VAULT[0]!])[0]).toMatchObject({ on: true });
  });
});

describe("policy features", () => {
  it("adds one feature per family, none named like an existing one", () => {
    const names = Object.keys(RISK_POLICY_FEATURES);
    for (const n of names) expect(FEATURE_NAMES as readonly string[]).not.toContain(n);
    const settings = new Set(Object.values(RISK_POLICY_FEATURES).map((f) => ("setting" in f ? f.setting : undefined)));
    for (const o of Object.keys(RECORD_OPTIONS) as RecordOption[]) {
      expect(names).toContain(RECORD_OPTIONS[o].feature);
      expect(settings).toContain(RECORD_OPTIONS[o].path[0]);
    }
    for (const o of Object.keys(LINE_OPTIONS) as LineOption[]) {
      expect(names).toContain(LINE_OPTIONS[o].feature);
      expect(settings).toContain(o);
    }
    expect(RISK_POLICY_FEATURES.plain_export).toEqual({ tools: [] });
  });
});

describe("warnings", () => {
  const facts = { id: "work", vault: VAULT, others: 5, store: "the Secret Service" };

  it("are in at most 80 columns and end with the question", () => {
    for (const o of Object.keys(RECORD_OPTIONS) as RecordOption[]) {
      const text = recordWarning(o, facts);
      for (const line of text.split("\n")) expect(line.length, `${o}: ${line}`).toBeLessThanOrEqual(80);
      expect(text.endsWith("Allow? [y/N]")).toBe(true);
      expect(text).toContain(`turno-browser set work ${RECORD_OPTIONS[o].flag} off`);
      expect(text).not.toContain("\u2014");
    }
  });

  it("name the vault from its index, and the store by its name", () => {
    const text = flat(recordWarning("noSandbox", facts));
    expect(text).toContain(
      'the Secret Service: the 2 sign-ins saved for "work" (github, mail), the 5 saved for your other identities, and the keys of your MCP servers',
    );
    expect(recordWarning("noSandbox", { id: "work" })).toContain("the secret store, with the keys of your MCP servers");
    const echo = recordWarning("echo", facts);
    expect(echo).toContain("      github (github.com): user name, password, one-time codes");
    expect(echo).toContain("      mail (mail.example.com): user name, password, pin");
    expect(echo).not.toContain("It applies from");
  });

  it("keep to 80 columns with the longest identity name, and their commands run when copied", () => {
    const id = "a".repeat(64);
    const long = { ...facts, id, vault: [{ key: "b".repeat(63), host: "c".repeat(60), items: ["password" as const] }] };
    for (const o of Object.keys(RECORD_OPTIONS) as RecordOption[]) {
      const text = recordWarning(o, { ...long, with: { noSiteIsolation: true, singleRenderer: true, echo: true } });
      for (const line of text.split("\n")) expect(line.length, `${o}: ${line}`).toBeLessThanOrEqual(80);
      expect(text.replace(/ \\\n +/g, " ")).toContain(`turno-browser set ${id} ${RECORD_OPTIONS[o].flag} off`);
    }
    for (const o of Object.keys(LINE_OPTIONS) as LineOption[])
      for (const name of ["work", id])
        for (const line of lineWarning(o, name).split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it("add the lines that depend on the identity's other records", () => {
    expect(recordWarning("singleRenderer", { id: "work" })).toContain("Site isolation still keeps");
    expect(recordWarning("singleRenderer", { id: "work", with: { noSiteIsolation: true } })).not.toContain(
      "Site isolation still keeps",
    );
    expect(recordWarning("singleRenderer", { id: "work" })).not.toContain("site isolation is off");
    expect(recordWarning("singleRenderer", { id: "work", with: { noSiteIsolation: true } })).toContain(
      'site isolation is off for "work"',
    );
    expect(recordWarning("noSiteIsolation", { id: "work", with: { singleRenderer: true } })).toContain(
      "one renderer per site is on",
    );
    expect(recordWarning("filledPageScripts", { id: "work", with: { echo: true } })).toContain(
      'With "show vault values" also on for "work"',
    );
  });

  it("have a version each, and lines for the warning-line options", () => {
    for (const o of Object.keys(RECORD_OPTIONS) as RecordOption[]) expect(RECORD_OPTIONS[o].warning).toBeGreaterThan(0);
    expect(RUN_WARNINGS).toEqual({ literalSecrets: 1, plaintextExport: 1 });
    for (const o of Object.keys(LINE_OPTIONS) as LineOption[]) expect(flat(lineWarning(o, "work"))).toContain('"work"');
  });

  it("for the exports, name what the file holds and the git repository", () => {
    const literal = literalSecretsWarning({
      flow: "submit-timesheet",
      file: "./timesheet.spec.ts",
      sites: [VAULT[0]!],
      params: [{ name: "pin", item: "work-pin" }],
      inGit: true,
    });
    expect(literal).toContain("  - github (github.com): user name, password, one-time code secret");
    expect(literal).toContain('  - the parameter "pin", from keychain:work-pin');
    expect(literal).toContain("add it to .gitignore first");
    expect(literal.endsWith("Write it? [y/N]")).toBe(true);
    const plain = plaintextExportWarning({
      id: "work",
      file: "./work.json",
      cookieSites: 214,
      storageOrigins: 37,
      vault: [{ ...VAULT[1]!, passkeys: 1 }],
    });
    expect(flat(plain)).toContain("the cookies of 214 sites and the saved data of 37");
    expect(flat(plain)).toContain("mail (password, pin, 1 passkey private key)");
    for (const text of [literal, plain])
      for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });
});

/**
 * F2: no mask turno writes may depend on the value's length, so a masked value tells nothing of
 * how long it was. Every default mark, for values from 4 to 64 characters, reads the same.
 */
describe("no mask reveals a value's length (F2)", () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => i + from);
  // Random-looking values, so token and storage masks apply at every length.
  const sample = (n: number) => Array.from({ length: n }, (_, i) => "Zq8xR3vK7pW2mN5t"[(i * 7 + n) % 16]).join("");
  /** What `render` gives for every length in `lengths`: one text, the same for all. */
  const same = (render: (value: string) => string, lengths = range(4, 64)) => {
    const out = new Set(lengths.map((n) => render(sample(n))));
    expect([...out]).toHaveLength(1);
    const [text] = out;
    // The value itself never shows, at any length.
    for (const n of lengths) expect(text).not.toContain(sample(n));
    return text!;
  };
  const redactor = () => new Redactor({ markId: () => "m" });

  it("vault values", () => {
    expect(
      same((value) => {
        const r = redactor();
        r.add(value, "github password");
        return r.text(`before ${value} after`);
      }),
    ).toBe("before [vault: github password] after");
  });

  it("user names", () => {
    expect(
      same((value) => {
        const r = redactor();
        r.addName(value, "github username");
        return r.text(`signed in as ${value} today`);
      }),
    ).toBe("signed in as [vault: github username] today");
  });

  it("sensitive fields", () => {
    expect(
      same((value) => {
        const r = redactor();
        r.addField(value, SENSITIVE_MARK);
        return r.text(`code ${value} sent`);
      }),
    ).toBe(`code ${SENSITIVE_MARK} sent`);
  });

  it("values masked elsewhere, where they show again", () => {
    expect(
      same((value) => {
        const r = redactor();
        r.addMasked(value, "[masked]");
        return r.text(`cookie read back: ${value}.`);
      }),
    ).toBe("cookie read back: [masked].");
  });

  it("tokens in an address's query, fragment, path and user info", () => {
    const query = same((value) => redactor().text(`opened https://app.example.com/cb?token=${value}&x=1 now`));
    expect(query).toMatch(/^opened https:\/\/app\.example\.com\/cb\?token=\[masked[^\]]*\]&x=1 now$/);
    const fragment = same((value) => redactor().text(`opened https://app.example.com/cb#access_token=${value} now`));
    expect(fragment).toMatch(/^opened https:\/\/app\.example\.com\/cb#access_token=\[masked[^\]]*\] now$/);
    const userinfo = same((value) => redactor().text(`opened https://alice:${value}@app.example.com/ now`));
    expect(userinfo).toMatch(/^opened https:\/\/\[masked[^\]]*\]@app\.example\.com\/ now$/);
    // A path segment is a token only from 16 characters and random-looking.
    const path = same(
      (value) => redactor().text(`opened https://app.example.com/reset/${value}/done now`),
      range(16, 64),
    );
    expect(path).toMatch(/^opened https:\/\/app\.example\.com\/reset\/\[masked[^\]]*\]\/done now$/);
  });

  it("storage values and cookies", () => {
    expect(same((value) => maskStorageValue("session", value))).toBe("[masked]");
    expect(same((value) => maskStorageValue("access_token", value))).toBe("[masked]");
    const cookie = (value: string, httpOnly: boolean, name = "prefs") =>
      maskCookieText(`${name}=${value} (domain: example.com, path: /)`, [
        { name, domain: "example.com", path: "/", httpOnly },
      ]);
    expect(same((value) => cookie(value, true))).toBe("prefs=[masked] (domain: example.com, path: /)");
    expect(same((value) => cookie(value, false, "session_id"))).toBe(
      "session_id=[masked] (domain: example.com, path: /)",
    );
  });
});
