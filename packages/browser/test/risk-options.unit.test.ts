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
import { maskStorageValue } from "../src/storage-mask.js";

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
    const states = riskOptionStates({}, { args: ["--no-sandbox"], turnoNoSandbox: true });
    expect(states.map(riskLevel)).toEqual(["warn"]);
    expect(riskOptionStates({}, { turnoNoSandbox: true }).map(riskLevel)).toEqual(["info"]);
  });

  it("lets --sandbox keep the sandbox on under a record, and says so", () => {
    const [s] = riskOptionStates({ chromeLaunch: { noSandbox: rec("noSandbox") } }, { args: ["--sandbox"] });
    expect(s).toMatchObject({ option: "noSandbox", on: false, note: "a server flag (--sandbox) keeps the sandbox on" });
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

  it("add the lines that depend on the identity's other records", () => {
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
    for (const o of Object.keys(LINE_OPTIONS) as LineOption[]) expect(lineWarning(o, "work")).toContain('"work"');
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
  const LENGTHS = Array.from({ length: 61 }, (_, i) => i + 4);
  // Random-looking values, so token and storage masks apply at every length.
  const sample = (n: number) => Array.from({ length: n }, (_, i) => "Zq8xR3vK7pW2mN5t"[(i * 7 + n) % 16]).join("");
  const same = (render: (value: string) => string) => {
    const out = new Set(LENGTHS.map((n) => render(sample(n))));
    expect([...out]).toHaveLength(1);
    return [...out][0]!;
  };

  it("vault values", () => {
    const mark = same((value) => {
      const r = new Redactor({ markId: () => "m" });
      r.add(value, "github password");
      return r.text(`before ${value} after`);
    });
    expect(mark).toBe("before [vault: github password] after");
  });

  it("user names", () => {
    same((value) => {
      const r = new Redactor({ markId: () => "m" });
      r.addName(value, "github username");
      return r.text(`signed in as ${value} today`);
    });
  });

  it("sensitive fields", () => {
    const mark = same((value) => {
      const r = new Redactor({ markId: () => "m" });
      r.addField(value, SENSITIVE_MARK);
      return r.text(`code ${value} sent`);
    });
    expect(mark).toBe(`code ${SENSITIVE_MARK} sent`);
  });

  it("tokens in addresses", () => {
    same((value) => {
      const r = new Redactor({ markId: () => "m" });
      return r.text(`opened https://app.example.com/cb?token=${value}&x=1 and ${value}`);
    });
  });

  it("storage values", () => {
    same((value) => maskStorageValue("session", value));
    same((value) => maskStorageValue("access_token", value));
  });
});
