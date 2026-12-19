import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import { standaloneHost } from "../../src/cli/context.js";
import { pasteIn, shellLine } from "../../src/cli/setup.js";
import { runDoctor } from "../../src/doctor.js";
import { extensionFolder, relativeFolderProblem } from "../../src/extensions.js";
import { identityStateDir } from "../../src/ids.js";
import { STANDALONE_NAMES } from "../../src/names.js";
import { planSettings } from "../../src/session-export.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  api = await real();
  api.addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

async function json(args: string[], env = sb.env) {
  const io = fakeIo(env);
  expect(await cli(api).run("set", [...args, "--json"], io)).toBe(0);
  return JSON.parse(io.lines.join("\n")).settings;
}
const refused = (args: string[], message: RegExp, env = sb.env) =>
  expect(cli(api).run("set", args, fakeIo(env))).rejects.toThrow(message);

/** An unpacked extension folder in the sandbox, of the given manifest version. */
function folder(name: string, version = 3, release = "1.0"): string {
  const dir = join(sb.home, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: version, name, version: release }));
  return dir;
}

/** Replaces `from` in a file with `to`, read literally; throws when the file has no `from`. */
function edit(file: string, from: string, to: string): void {
  const text = readFileSync(file, "utf8");
  const edited = text.replace(from, () => to);
  if (edited === text) throw new Error(`${file} has no ${from}`);
  writeFileSync(file, edited);
}

async function show(host = standaloneHost()): Promise<string> {
  const io = fakeIo(sb.env);
  expect(await cli(api, {}, host).run("show", ["work"], io)).toBe(0);
  return io.lines.join("\n");
}
async function doctor(): Promise<string[]> {
  const report = await runDoctor({ env: sb.env, launch: false, chrome: () => undefined, otherBrowsers: () => [] });
  return report.checks.filter((c) => /^extension /.test(c.text)).map((c) => `${c.level} ${c.text}`);
}

describe("the person's own extensions on the command line", () => {
  it("set adds and removes folders in format 18, and refuses what Chrome would not run", async () => {
    const [one, two] = [folder("one"), folder("two")];
    expect(await json(["work", "--extension", one, "--extension", two])).toMatchObject({
      extensions: [one, two],
      version: 18,
    });
    expect((await json(["work", "--no-extension", one])).extensions).toEqual([two]);
    expect((await json(["work", "--no-extensions"])).extensions).toBeUndefined();
    await refused(["work", "--extension", folder("old", 2)], /Chrome no longer runs Manifest V2 extensions/);
    await refused(["work", "--extension", "one"], /is not an absolute path/);
    await refused(["work", "--extension", sb.home], /has no manifest.json/);
    await json(["work", "--extension", one]);
    await refused(["work", "--engine", "lightpanda"], /extensions does not go with the lightpanda engine/);
    // A policy that turns them off keeps the stored list, which then loads nothing, and refuses a new one.
    expect((await json(["work", "--disable", "extensions"])).extensions).toEqual([one]);
    await refused(["work", "--extension", two], /policy.disabled has "extensions"/);
  });

  it("refuses adding one in an agent session, lets removing through, and never exports them", async () => {
    const agent = { ...sb.env, CLAUDECODE: "1" };
    await refused(["work", "--extension", folder("one")], /only in your own terminal, not in an agent session/, agent);
    expect(api.checkIdentitySettings("work", sb.env).settings?.extensions).toBeUndefined();
    await json(["work", "--extension", folder("one")]);
    expect((await json(["work", "--no-extensions"], agent)).extensions).toBeUndefined();
    const plan = planSettings({ extensions: [folder("one")] }, undefined);
    expect(plan.patch).toEqual({});
    expect(plan.leftOut).toEqual([{ key: "extensions", why: expect.stringMatching(/the folders are this machine's/) }]);
  });

  it("show names each one, and says when a folder changed since it was set, is missing or unreadable", async () => {
    const [one, two] = [folder("one"), folder("two")];
    await json(["work", "--extension", one, "--extension", two]);
    expect(await show()).toContain(`one 1.0 (${one})`);
    folder("one", 3, "2.0");
    rmSync(two, { recursive: true });
    const changed = await show();
    expect(changed).toContain(`one 2.0 (${one}) changed since it was set: then one 1.0, now one 2.0`);
    expect(changed).toContain(`${two} does not exist`);
    await json(["work", "--extension", one]);
    expect(await show()).not.toContain("changed since it was set");
    // On Windows chmod only sets the read-only attribute: a 0o200 file stays readable.
    if (process.platform !== "win32") {
      chmodSync(join(one, "manifest.json"), 0o200);
      expect(await show()).toMatch(/the manifest.json of .* cannot be read \(EACCES\)/);
    }
  });

  it("a broken link, an unreadable folder or a looping link inside one never stops set or show", async () => {
    const one = folder("one");
    symlinkSync(join(one, "nowhere"), join(one, "broken"));
    symlinkSync(one, join(one, "loop"));
    mkdirSync(join(one, "node_modules", "locked"), { recursive: true });
    chmodSync(join(one, "node_modules", "locked"), 0o000);
    try {
      await json(["work", "--extension", one]);
      expect(await show()).toContain(`one 1.0 (${one})`);
      expect(await show()).not.toContain("changed since it was set");
      rmSync(join(one, "broken"));
      expect(await show()).toContain(`one 1.0 (${one}) changed since it was set: then one 1.0, now one 1.0`);
    } finally {
      chmodSync(join(one, "node_modules", "locked"), 0o700);
    }
  });

  it("a listed folder with no record warns that whether it changed is unknown", async () => {
    const [one, two] = [folder("one"), folder("two")];
    const unrecorded = `one 1.0 (${one}) is not recorded: whether it changed since it was set is unknown; run${pasteIn()} turno-browser set work --extension ${shellLine([one])} to record it`;
    // Listed before records were kept: identity.json alone.
    api.writeIdentitySettings("work", { extensions: [one] }, sb.env);
    expect(await show()).toContain(unrecorded);
    await json(["work", "--extension", one, "--extension", two]);
    expect(await show()).not.toContain("is not recorded");
    // A set that fails after the record of `one` was dropped: identity.json still lists it.
    await refused(["work", "--no-extension", one, "--timezone", "Not/AZone"], /Not\/AZone/);
    expect(api.checkIdentitySettings("work", sb.env).settings?.extensions).toEqual([one, two]);
    expect(await show()).toContain(unrecorded);
  });

  it("spells a folder one way, so /a and /a/ are one entry", async () => {
    const one = folder("one");
    expect((await json(["work", "--extension", one, "--extension", `${one}/`])).extensions).toEqual([one]);
  });

  it("finds an entry and its record stored as /a/ before, and drops it as /a", async () => {
    const one = folder("one");
    await json(["work", "--extension", one]);
    const records = join(identityStateDir("work", sb.env), "extensions.json");
    // As JSON spells them: a Windows folder's backslashes are escaped in the file.
    edit(records, JSON.stringify(one), JSON.stringify(`${one}/`));
    api.writeIdentitySettings("work", { extensions: [`${one}/`] }, sb.env);
    expect(await show()).toContain(`one 1.0 (${one}/)`);
    expect(await show()).not.toContain("is not recorded");
    expect((await json(["work", "--no-extension", one])).extensions).toBeUndefined();
  });

  it("calls an old list naming one folder as /a and /a/ a folder named twice", async () => {
    const one = folder("one");
    await json(["work", "--extension", one]);
    const file = api.checkIdentitySettings("work", sb.env).path;
    // As JSON spells them: a Windows folder's backslashes are escaped in the file.
    const [plain, slashed] = [JSON.stringify(one), JSON.stringify(`${one}/`)];
    edit(file, plain, `${plain}, ${slashed}`);
    expect(api.checkIdentitySettings("work", sb.env).problems).toContain("extensions names a folder twice");
  });

  it("refuses a relative folder in --no-extension, and C: on Windows", async () => {
    await json(["work", "--extension", folder("one")]);
    await refused(["work", "--no-extension", "one"], /the extension folder one is not an absolute path/);
    expect(relativeFolderProblem("C:", "win32")).toBe("the extension folder C: is not an absolute path");
    for (const dir of ["\\\\srv", "\\\\srv\\"])
      expect(relativeFolderProblem(dir, "win32")).toMatch(/names a server but no share/);
    for (const dir of ["\\\\srv\\share", "\\\\srv\\share\\x"])
      expect(relativeFolderProblem(dir, "win32")).toBeUndefined();
  });

  it("keeps a Windows drive root and share root, and takes the separator off any other folder", () => {
    expect(extensionFolder("C:\\my ext\\", "win32")).toBe("C:\\my ext");
    expect(extensionFolder("C:\\", "win32")).toBe("C:\\");
    expect(extensionFolder("\\\\srv\\share\\", "win32")).toBe("\\\\srv\\share\\");
  });

  it("the hint to record a folder quotes the path so it pastes as it is", async () => {
    const odd = folder("it's mine");
    api.writeIdentitySettings("work", { extensions: [odd] }, sb.env);
    // As a POSIX shell reads it, or on Windows PowerShell.
    const quoted = process.platform === "win32" ? `'${odd.replace(/'/g, "''")}'` : `'${odd.replace(/'/g, `'\\''`)}'`;
    expect(await show()).toContain(`run${pasteIn()} turno-browser set work --extension ${quoted} to record it`);
  });

  it("the hint to record a folder names the set command the way the host types it", async () => {
    const one = folder("one");
    api.writeIdentitySettings("work", { extensions: [one] }, sb.env);
    const turno = {
      ...standaloneHost(),
      names: { ...STANDALONE_NAMES, identity: (sub: string, id: string) => `turno identity ${sub} browser:${id}` },
    };
    expect(await show(turno)).toContain(
      `run${pasteIn()} turno identity set browser:work --extension ${shellLine([one])} to record it`,
    );
  });

  it("the hint quotes a folder whose path has a ~, as a Windows short name such as RUNNER~1 has", async () => {
    const short = folder("RUNNER~1");
    api.writeIdentitySettings("work", { extensions: [short] }, sb.env);
    expect(shellLine([short], "win32")).toBe(`'${short}'`);
    expect(shellLine([short], "linux")).toBe(`'${short}'`);
    expect(await show()).toContain(`run${pasteIn()} turno-browser set work --extension '${short}' to record it`);
  });

  it("doctor prints one line per extension, and warns when one changed, is missing or cannot be read", async () => {
    const [one, two] = [folder("one"), folder("two")];
    symlinkSync(join(one, "nowhere"), join(one, "broken"));
    symlinkSync(one, join(one, "loop"));
    await json(["work", "--extension", one, "--extension", two]);
    expect(await doctor()).toEqual([`ok extension one 1.0 (${one})`, `ok extension two 1.0 (${two})`]);
    folder("one", 3, "2.0");
    rmSync(two, { recursive: true });
    expect(await doctor()).toEqual([
      `warn extension one 2.0 (${one}) changed since it was set: then one 1.0, now one 2.0`,
      `warn extension ${two} does not exist`,
    ]);
    // On Windows chmod only sets the read-only attribute: a 0o200 file stays readable.
    if (process.platform !== "win32") {
      chmodSync(join(one, "manifest.json"), 0o200);
      expect((await doctor())[0]).toMatch(/^warn extension the manifest.json of .* cannot be read \(EACCES\)/);
    }
  });
});
