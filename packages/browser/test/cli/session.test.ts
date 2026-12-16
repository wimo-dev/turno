import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions as BrowserApi } from "../../src/api.js";
import type { CliDeps, VaultInput } from "../../src/cli/context.js";
import * as session from "../../src/cli/session.js";
import { parseExpiry } from "../../src/cli/session.js";
import { identityStateDir } from "../../src/ids.js";
import { importSettingsPlan } from "../../src/session-export.js";
import { readIdentitySettings, writeIdentitySettings } from "../../src/settings.js";
import { type Sandbox, sandbox, expectMode } from "../helpers/sandbox.js";
import { ctx, fakeIo } from "./helpers.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const PASS = "a long enough passphrase";
const SUMMARY = {
  identity: "work",
  createdAt: "2026-11-18T00:00:00.000Z",
  expiresAt: "2026-11-25T00:00:00.000Z",
  cookies: 3,
  origins: 2,
};

interface Calls {
  exported: { id: string; options: { passphrase: string; expiresInMs?: number } }[];
  imported: { options: { passphrase: string; as?: string; opened?: unknown } }[];
  read?: unknown[];
}

function fakeModule(calls: Calls, existing: string[] = ["work"]): BrowserApi {
  const fake = {
    assertIdentityId: (id: string) => {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id))
        throw Object.assign(new Error(`invalid identity id "${id}"`), { name: "IdentityError" });
    },
    identityExists: (id: string) => existing.includes(id),
    exportSession: async (id: string, options: Calls["exported"][number]["options"]) => {
      calls.exported.push({ id, options });
      return { sealed: '{"format":"turno-browser-session"}\n', summary: SUMMARY };
    },
    readSessionExport: async (_text: string, passphrase: string) => {
      if (passphrase !== PASS)
        throw Object.assign(new Error("wrong passphrase, or the file was changed"), { name: "SealError" });
      const opened = { payload: {}, summary: SUMMARY };
      calls.read?.push(opened);
      return opened;
    },
    importSession: async (_text: string, options: Calls["imported"][number]["options"]) => {
      calls.imported.push({ options });
      const id = options.as ?? "work";
      return { ...SUMMARY, identity: id, created: !existing.includes(id) };
    },
  };
  return fake as unknown as BrowserApi;
}

function input(over: Partial<VaultInput> = {}): VaultInput {
  return {
    isTty: () => false,
    hidden: async () => PASS,
    visible: async () => "",
    stdin: async () => `${PASS}\n`,
    ...over,
  };
}

type Asks = Pick<CliDeps, "interactive" | "confirm">;
const deps = (answer: boolean, interactive = true): Asks => ({
  interactive: () => interactive,
  confirm: async () => answer,
});
type IoOf = Parameters<typeof session.exportSession>[2];
const exportSession = (m: BrowserApi, args: string[], io: IoOf, inp: VaultInput) =>
  session.exportSession(ctx(m, { input: inp }), args, io);
const importSession = (m: BrowserApi, args: string[], io: IoOf, d: Asks, inp: VaultInput) =>
  session.importSession(ctx(m, { ...d, input: inp }), args, io);
const run = (p: Promise<number>) => p.then(String, (e: Error) => e.message);

describe("storage-state", () => {
  const STATE = { cookies: [{ name: "sid", value: "cookie-value-42" }], origins: [] };
  const write = (args: string[], env = sb.env) => {
    const m = { exportStorageState: async () => STATE } as unknown as BrowserApi;
    return session.storageState(ctx(m), args, fakeIo(env));
  };

  it("writes the state unmasked with mode 600, never over a file without --force, and never in an agent session", async () => {
    const out = join(sb.home, "work.state.json");
    expect(await run(write(["work", "--out", out], { ...sb.env, CLAUDECODE: "1" }))).toMatch(
      /runs only in your own terminal, not in an agent session/,
    );
    expect(existsSync(out)).toBe(false);
    expect(await write(["work", "--out", out])).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(STATE);
    expectMode(out, 0o600);
    expect(await run(write(["work", "--out", out]))).toMatch(/exists; pass --force/);
    expect(await write(["work", "--out", out, "--force"])).toBe(0);
  });
});

describe("export", () => {
  it("writes the sealed file with mode 600, refuses to overwrite without --force, never prints the passphrase", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const out = join(sb.home, "work.session");
    const io = fakeIo(sb.env);
    expect(await exportSession(fakeModule(calls), ["work", "--out", out, "--expires", "2d"], io, input())).toBe(0);
    expect(calls.exported[0]!.options.passphrase === PASS).toBe(true);
    expect(calls.exported[0]!.options.expiresInMs).toBe(2 * 24 * 3600_000);
    expectMode(out, 0o600);
    expect(readFileSync(out, "utf8")).toContain("turno-browser-session");
    const text = [...io.lines, ...io.errors].join("\n");
    expect(text).toMatch(/3 cookies, storage of 2 sites/);
    expect(text).toMatch(/holds no vault credentials/);
    expect(text).not.toContain(PASS);
    expect(await run(exportSession(fakeModule(calls), ["work", "--out", out], fakeIo(sb.env), input()))).toMatch(
      /exists; pass --force/,
    );
    // --force replaces the file with a new one of mode 600, whatever mode the old one had.
    chmodSync(out, 0o644);
    expect(await exportSession(fakeModule(calls), ["work", "--out", out, "--force"], fakeIo(sb.env), input())).toBe(0);
    expectMode(out, 0o600);
    expect(readdirSync(sb.home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("--force is not stopped by a stale temporary file, and leaves none behind when it fails", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const out = join(sb.home, "work.session");
    writeFileSync(out, "old");
    const stale = `${out}.${process.pid}.tmp`;
    writeFileSync(stale, "stale");
    expect(await exportSession(fakeModule(calls), ["work", "--out", out, "--force"], fakeIo(sb.env), input())).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("turno-browser-session");
    expect(readFileSync(stale, "utf8")).toBe("stale");
    // A folder where the file would go: the rename fails, and the temporary file goes too.
    const folder = join(sb.home, "folder.session");
    mkdirSync(join(folder, "inside"), { recursive: true });
    const r = await run(
      exportSession(fakeModule(calls), ["work", "--out", folder, "--force"], fakeIo(sb.env), input()),
    );
    expect(r).not.toMatch(/pass --force/);
    expect(readdirSync(sb.home).filter((f) => f.startsWith("folder.session."))).toEqual([]);
  });

  it("keeps an exports record it cannot read, and says the new export is not in it", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const record = join(identityStateDir("work", sb.env), "exports.json");
    mkdirSync(join(record, ".."), { recursive: true });
    writeFileSync(record, '{"files":');
    const io = fakeIo(sb.env);
    expect(await exportSession(fakeModule(calls), ["work", "--out", join(sb.home, "w.session")], io, input())).toBe(0);
    expect(readFileSync(record, "utf8")).toBe('{"files":');
    expect(io.errors.join("\n")).toMatch(/remove will not know of this export/);
  });

  it("says the length rule in the first prompt and asks again after a short or differing passphrase", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const prompts: string[] = [];
    const answers = ["too short", PASS, "something else entirely", PASS, PASS];
    const tty = input({
      isTty: () => true,
      hidden: async (prompt) => {
        prompts.push(prompt);
        return answers.shift()!;
      },
    });
    const io = fakeIo({ ...sb.env, TURNO_NO_INPUT: "0" });
    expect(await exportSession(fakeModule(calls), ["work", "--out", join(sb.home, "x.session")], io, tty)).toBe(0);
    expect(prompts).toEqual([
      "Passphrase, 12 characters or more (input hidden): ",
      "Passphrase, 12 characters or more (input hidden): ",
      "Passphrase again: ",
      "Passphrase, 12 characters or more (input hidden): ",
      "Passphrase again: ",
    ]);
    expect(io.errors).toEqual([
      "the passphrase needs at least 12 characters; try again",
      "the passphrases differ; try again",
    ]);
    expect(calls.exported[0]!.options.passphrase === PASS).toBe(true);
  });

  it("gives up after three tries on a terminal, and checks a piped passphrase once, before opening Chrome", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const out = join(sb.home, "x.session");
    const tty = input({ isTty: () => true, hidden: async () => "short" });
    const io = fakeIo({ ...sb.env, TURNO_NO_INPUT: "0" });
    expect(await run(exportSession(fakeModule(calls), ["work", "--out", out], io, tty))).toBe(
      "the passphrase needs at least 12 characters; nothing was written",
    );
    expect(io.errors).toHaveLength(2);
    const piped = input({ stdin: async () => "short\n" });
    expect(await run(exportSession(fakeModule(calls), ["work", "--out", out], fakeIo(sb.env), piped))).toMatch(
      /needs at least 12 characters \(the first line of stdin\); nothing was written/,
    );
    expect(existsSync(out)).toBe(false);
    expect(calls.exported).toEqual([]);
  });

  it("names the agent variable when a terminal an agent opened cannot answer", async () => {
    const tty = input({ isTty: () => true });
    const io = fakeIo({ ...sb.env, TURNO_NO_INPUT: undefined, CLAUDECODE: "1" });
    expect(await run(exportSession(fakeModule({ exported: [], imported: [] }), ["work", "--out", "x"], io, tty))).toBe(
      "export needs an answer: CLAUDECODE is set (an agent session), so turno-browser will not ask; a person at this terminal can run it with TURNO_NO_INPUT=0, or pass the passphrase on stdin",
    );
  });

  it("checks its arguments", async () => {
    const m = fakeModule({ exported: [], imported: [] });
    expect(await run(exportSession(m, ["work"], fakeIo(sb.env), input()))).toMatch(/--out/);
    expect(await run(exportSession(m, ["nobody", "--out", "x"], fakeIo(sb.env), input()))).toMatch(/does not exist/);
    expect(await run(exportSession(m, [], fakeIo(sb.env), input()))).toMatch(/usage: turno-browser export/);
    expect(() => parseExpiry("91d")).toThrow(/up to 90d/);
    expect(() => parseExpiry("5m")).toThrow(/like 7d or 12h/);
    expect(parseExpiry("12h")).toBe(12 * 3600_000);
  });
});

describe("import", () => {
  const file = () => {
    const f = join(sb.home, "in.session");
    writeFileSync(f, '{"format":"turno-browser-session"}');
    return f;
  };

  it("creates a new identity without asking, from the export it read once", async () => {
    const calls: Calls = { exported: [], imported: [], read: [] };
    const io = fakeIo(sb.env);
    expect(await importSession(fakeModule(calls), [file(), "--as", "laptop"], io, deps(false, false), input())).toBe(0);
    expect(calls.imported[0]!.options.as).toBe("laptop");
    // The import takes what the first read opened, so the key is derived once.
    expect(calls.read).toHaveLength(1);
    expect(calls.imported[0]!.options.opened).toBe(calls.read![0]);
    expect(io.lines.join("\n")).toMatch(/created browser identity "laptop" with 3 cookies/);
    expect(io.lines.join("\n")).toMatch(
      /the export holds no settings \(an older turno-browser made it\): "laptop" keeps its own; change them with turno-browser set laptop/,
    );
  });

  it("shows each settings change before asking, keeps the identity's policy, and asks for a risky change even on a new identity", async () => {
    writeIdentitySettings("work", { locale: "en-US", policy: { allowedDomains: ["example.com"] } }, sb.env);
    const settings = {
      version: 14,
      locale: "es-MX",
      lastClick: false,
      policy: { allowedDomains: ["example.org"] },
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-11-01T00:00:00.000Z",
    };
    const io = fakeIo(sb.env);
    let shownFirst: string[] = [];
    const withSettings = {
      ...fakeModule({ exported: [], imported: [] }),
      readSessionExport: async () => ({ payload: { settings }, summary: { ...SUMMARY, settings: true } }),
      importSession: async (_t: string, o: { as?: string; takePolicy?: boolean }) => {
        const id = o.as ?? "work";
        const settingsPlan = importSettingsPlan(settings, id, sb.env, { takePolicy: o.takePolicy });
        writeIdentitySettings(id, settingsPlan.patch, sb.env);
        return { ...SUMMARY, settings: true, identity: id, created: false, settingsPlan };
      },
    } as unknown as BrowserApi;
    const asked = {
      interactive: () => true,
      confirm: async () => {
        shownFirst = [...io.lines];
        return true;
      },
    };
    expect(await importSession(withSettings, [file()], io, asked, input())).toBe(0);
    expect(shownFirst).toEqual([
      "settings it changes:",
      '  locale: "en-US" -> "es-MX"',
      "  lastClick: (not set) -> false",
      "left out policy: this identity keeps its own policy; pass --take-policy to use the export's",
    ]);
    expect(io.lines.slice(shownFirst.length)).toEqual([
      'replaced the session of browser identity "work" with 3 cookies, the storage of 2 sites and its settings, exported from "work" on 2026-11-18T00:00:00.000Z',
      'updated identity.json of "work"; the next Chrome start of browser-work uses it',
    ]);
    expect(readIdentitySettings("work", sb.env)?.policy).toEqual({ allowedDomains: ["example.com"] });
    expect(
      await run(importSession(withSettings, [file(), "--as", "laptop"], fakeIo(sb.env), deps(false, false), input())),
    ).toMatch(/^import \(it changes lastClick\) needs an answer; pass --yes/);
  });

  it("shows a risky value whole before asking, so a long field cannot hide act.endpoint", async () => {
    const settings = {
      act: { provider: "chat-completions", model: "m".repeat(200), endpoint: "https://models.example.net/v1" },
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-11-01T00:00:00.000Z",
    };
    const io = fakeIo(sb.env);
    let question = "";
    let shownFirst: string[] = [];
    const m = {
      ...fakeModule({ exported: [], imported: [] }),
      readSessionExport: async () => ({ payload: { settings }, summary: { ...SUMMARY, settings: true } }),
    } as unknown as BrowserApi;
    const asked = {
      interactive: () => true,
      confirm: async (q: string) => {
        question = q;
        shownFirst = [...io.lines];
        return false;
      },
    };
    expect(await importSession(m, [file(), "--as", "laptop"], io, asked, input())).toBe(1);
    expect(question).toMatch(/\(it changes act\)/);
    const before = shownFirst.join("\n");
    expect(before).toContain('"endpoint":"https://models.example.net/v1"');
    expect(before).toMatch(/natural language actions: each call sends the instruction and a snapshot/);
  });

  it("refuses a proxy change in an agent session, even with --yes", async () => {
    const settings = { proxy: { server: "http://proxy.example.com:8080" }, updated: "2026-11-01T00:00:00.000Z" };
    const calls: Calls = { exported: [], imported: [] };
    const m = {
      ...fakeModule(calls),
      readSessionExport: async () => ({ payload: { settings }, summary: { ...SUMMARY, settings: true } }),
    } as unknown as BrowserApi;
    sb.env.CLAUDECODE = "1";
    const args = [file(), "--as", "laptop", "--yes"];
    expect(await run(importSession(m, args, fakeIo(sb.env), deps(true), input()))).toMatch(
      /^import changes the proxy: .* not in an agent session/,
    );
    expect(calls.imported).toEqual([]);
  });

  it("asks before replacing an existing identity's session, and needs --yes without a terminal", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const no = fakeIo(sb.env);
    expect(await importSession(fakeModule(calls), [file()], no, deps(false), input())).toBe(1);
    expect(no.lines.join("\n")).toMatch(/nothing imported/);
    expect(await run(importSession(fakeModule(calls), [file()], fakeIo(sb.env), deps(false, false), input()))).toMatch(
      /--yes/,
    );
    expect(calls.imported).toEqual([]);
    expect(await importSession(fakeModule(calls), [file(), "--yes"], fakeIo(sb.env), deps(false, false), input())).toBe(
      0,
    );
    expect(calls.imported).toHaveLength(1);
  });

  it("shows what it would do with --dry-run, and reports a wrong passphrase in one line", async () => {
    const calls: Calls = { exported: [], imported: [] };
    const io = fakeIo(sb.env);
    expect(await importSession(fakeModule(calls), [file(), "--dry-run"], io, deps(false), input())).toBe(0);
    expect(io.lines.join("\n")).toMatch(/\(dry run\) would replace the session of browser identity "work"/);
    expect(calls.imported).toEqual([]);
    const wrong = input({ stdin: async () => "not the passphrase\n" });
    const err = await importSession(fakeModule(calls), [file()], fakeIo(sb.env), deps(true), wrong).catch(
      (e: Error) => e,
    );
    expect((err as Error).message).toBe("wrong passphrase, or the file was changed");
  });
});
