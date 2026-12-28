import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_API } from "../src/cli/commands/browser.js";
import { type BrowserUpdateDeps, finishUpgrade, runUpgrade, updateBrowser } from "../src/cli/commands/upgrade.js";
import { paths } from "../src/core/paths.js";
import { packageInfo } from "../src/core/version.js";
import { fakeCommand, fakeIo } from "./helpers/cli.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

const NPM = "npm/lib/node_modules";
const OLD_API = { major: BROWSER_API.major, minor: BROWSER_API.minor - 1 };

/** turno-cli in the node_modules folder `rel` (relative to HOME), published with turno-browser `pin`. */
function turno(rel = NPM, pin = "0.30.0"): string {
  sb.write(
    `${rel}/turno-cli/package.json`,
    JSON.stringify({ name: "turno-cli", version: "0.20.0", devDependencies: { "turno-browser": pin } }),
  );
  return join(sb.home, rel, "turno-cli");
}

/** A turno-browser of this version and API in the node_modules folder `rel`. */
function browser(rel: string, version: string, api = OLD_API): void {
  sb.write(
    `${rel}/turno-browser/package.json`,
    JSON.stringify({ name: "turno-browser", version, type: "module", main: "index.js" }),
  );
  sb.write(`${rel}/turno-browser/index.js`, `export const API_VERSION = ${JSON.stringify(api)};\n`);
}

/** Each tool's global folder, as the tool would say: npm's only, unless the test says otherwise. */
const npmOnly = (method: string) => (method === "npm" ? join(sb.home, NPM) : undefined);

async function finish(deps: BrowserUpdateDeps, status = 0): Promise<{ out: string[]; ran: string[][]; ok: boolean }> {
  const ran: string[][] = [];
  const io = fakeIo(sb.env);
  const ok = await updateBrowser(io, {
    globalFolder: npmOnly,
    run: (step) => {
      ran.push(step);
      return status;
    },
    ...deps,
  });
  return { out: [...io.lines, ...io.errors], ran, ok };
}

describe("upgrade --finish and turno-browser", () => {
  it("updates a turno-browser in the global folder of turno's tool when it is older than turno's", async () => {
    const self = turno();
    browser(NPM, "0.19.0");
    const { out, ran, ok } = await finish({ self, install: { method: "npm", root: self } });
    expect(ran).toEqual([["npm", "install", "--global", "turno-browser@0.30.0"]]);
    expect(out[0]).toMatch(/^turno-browser 0\.19\.0 in .* is older than 0\.30\.0, which this turno was published with/);
    expect(out).toContain("$ npm install --global turno-browser@0.30.0");
    expect(ok).toBe(true);
  });

  it("updates one with the API this turno needs when its version is lower", async () => {
    const self = turno();
    browser(NPM, "0.29.0", BROWSER_API);
    const { ran } = await finish({ self, install: { method: "npm", root: self } });
    expect(ran).toEqual([["npm", "install", "--global", "turno-browser@0.30.0"]]);
  });

  it("does nothing when none is installed, when it is as new or newer, or for a checkout", async () => {
    let self = turno();
    const install = { method: "npm" as const, root: self };
    expect(await finish({ self, install })).toEqual({ out: [], ran: [], ok: true });
    for (const version of ["0.30.0", "0.31.0"]) {
      browser(NPM, version);
      expect(await finish({ self, install })).toEqual({ out: [], ran: [], ok: true });
    }
    browser(NPM, "0.19.0");
    self = turno(NPM, "workspace:*");
    expect(await finish({ self, install })).toEqual({ out: [], ran: [], ok: true });
  });

  it("prints the command for one installed with another tool, and runs nothing", async () => {
    // turno from pnpm (one group per global package), turno-browser from npm.
    const self = turno("pnpm-home/global/v11/aaa-0/node_modules");
    browser(NPM, "0.19.0");
    const { out, ran } = await finish({ self, install: { method: "pnpm", root: self } });
    expect(ran).toEqual([]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/is older than 0\.30\.0, .*; update it: npm install --global turno-browser@0\.30\.0$/);
  });

  it("only prints the command for one bun installed, even beside a turno bun installed", async () => {
    const BUN = ".bun/install/global/node_modules";
    const self = turno(BUN);
    browser(BUN, "0.19.0");
    const { out, ran } = await finish({ self, install: { method: "bun", root: self }, globalFolder: undefined });
    expect(ran).toEqual([]);
    expect(out).toEqual([expect.stringMatching(/; update it: bun add --global turno-browser@0\.30\.0$/)]);
  });

  it("prints the pnpm command for one in its own pnpm 11 group, which pnpm root --global does not name", async () => {
    // pnpm 11 and later: each global package in its own group under global/v11, linked from the store.
    const store = "pnpm-home/store/v11/links/@";
    const self = turno(`${store}/turno-cli/0.20.0/aa/node_modules`);
    browser(`${store}/turno-browser/0.19.0/bb/node_modules`, "0.19.0");
    const v11 = join(sb.home, "pnpm-home/global/v11");
    for (const [group, pkg, real] of [
      ["aaa-0", "turno-cli", self],
      ["bbb-1", "turno-browser", join(sb.home, store, "turno-browser/0.19.0/bb/node_modules/turno-browser")],
    ] as const) {
      mkdirSync(join(v11, group, "node_modules"), { recursive: true });
      symlinkSync(real, join(v11, group, "node_modules", pkg));
    }
    const pnpmRoot = (method: string) => (method === "pnpm" ? v11 : undefined);
    const { out, ran, ok } = await finish({ self, install: { method: "pnpm", root: self }, globalFolder: pnpmRoot });
    expect(ran).toEqual([]);
    expect(out).toEqual([
      expect.stringMatching(/ is older than 0\.30\.0, .*; update it: pnpm add --global turno-browser@0\.30\.0$/),
    ]);
    expect(ok).toBe(true);
    // pnpm cannot say where its groups are, and npm's folder has no copy: one line, exit 0.
    const failed = (method: string) =>
      method === "pnpm" ? new Error("`pnpm root --global` failed (exit 1)") : join(sb.home, NPM);
    expect(await finish({ self, install: { method: "pnpm", root: self }, globalFolder: failed })).toEqual({
      out: ["turno-browser: `pnpm root --global` failed (exit 1), so turno did not look there"],
      ran: [],
      ok: true,
    });
  });

  it("prints the pnpm command for one in turno's own pnpm group, and installs in pnpm 10's one folder", async () => {
    const group = "pnpm/global/v11/aaa-0/node_modules";
    const self = turno(group);
    browser(group, "0.30.0");
    const asked: string[] = [];
    const v11 = (method: string) => {
      asked.push(method);
      return method === "pnpm" ? join(sb.home, "pnpm/global/v11") : undefined;
    };
    const install = { method: "pnpm" as const, root: self };
    // As new as the pin beside turno: no tool is asked anything.
    expect(await finish({ self, install, globalFolder: v11 })).toEqual({ out: [], ran: [], ok: true });
    expect(asked).toEqual([]);
    browser(group, "0.19.0");
    const r = await finish({ self, install, globalFolder: v11 });
    expect([r.ran, r.out]).toEqual([
      [],
      [expect.stringMatching(/; update it: pnpm add --global turno-browser@0\.30\.0$/)],
    ]);
    // pnpm 10 keeps every global package in one folder, which it names: the update runs there.
    const flat = "pnpm/global/5/node_modules";
    const old = turno(flat);
    browser(flat, "0.19.0");
    const pnpm10 = (method: string) => (method === "pnpm" ? join(sb.home, flat) : undefined);
    const { ran } = await finish({ self: old, install: { method: "pnpm", root: old }, globalFolder: pnpm10 });
    expect(ran).toEqual([["pnpm", "add", "--global", "turno-browser@0.30.0"]]);
  });

  it("prints, without a global command, for one in a project's node_modules", async () => {
    const self = turno("project/node_modules");
    browser("project/node_modules", "0.19.0");
    const { out, ran } = await finish({ self, install: { method: "npm", root: self } });
    expect(ran).toEqual([]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/; update it to 0\.30\.0 with the tool that installed it$/);
  });

  it("installs nothing for a prerelease or build on either side, which it does not compare", async () => {
    const self = turno(NPM, "1.0.0-rc.2+build");
    browser(NPM, "1.0.0-rc.10");
    const { out, ran } = await finish({ self, install: { method: "npm", root: self } });
    expect(ran).toEqual([]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/may be older than 1\.0\.0-rc\.2\+build, .*\(a prerelease is not compared\); update it: /);
  });

  it.skipIf(process.platform === "win32")(
    "installs only in the global folder the tool reports, and says when the tool cannot say where that is",
    async () => {
      // turno and turno-browser in two pnpm 11 groups of one tree; the pnpm on PATH uses another.
      const groups = ".local/share/pnpm/global/v11";
      const self = turno(`${groups}/aaa-0/node_modules`);
      browser(`${groups}/bbb-1/node_modules`, "0.19.0");
      const deps = { self, install: { method: "pnpm" as const, root: self }, globalFolder: undefined };
      fakeCommand(sb, "pnpm", `echo "$HOME/other-pnpm/node_modules"`);
      let r = await finish(deps);
      expect(r.ran).toEqual([]);
      // A copy in a pnpm group gets the command, printed: the group is not the folder pnpm names.
      expect(r.out).toEqual([expect.stringMatching(/; update it: pnpm add --global turno-browser@0\.30\.0$/)]);
      fakeCommand(sb, "pnpm", "exit 1");
      r = await finish(deps);
      expect(r.ran).toEqual([]);
      expect(r.out).toEqual([
        expect.stringMatching(
          /; `pnpm root --global` failed \(exit 1\), so turno cannot tell where it installs: update it: pnpm add --global turno-browser@0\.30\.0$/,
        ),
      ]);
      // No copy found anywhere, and npm cannot say where its global folder is: one line, exit 0.
      fakeCommand(sb, "npm", "exit 1");
      const lone = turno("lone/node_modules");
      expect(await finish({ ...deps, self: lone })).toEqual({
        out: ["turno-browser: `npm root --global` failed (exit 1), so turno did not look there"],
        ran: [],
        ok: true,
      });
    },
  );

  it("says nothing when the installed version is the pin itself, a prerelease included", async () => {
    // Before, an equal prerelease got "may be older than 1.0.0-rc.2, which this turno was published with".
    for (const version of ["1.0.0-rc.2", "0.30.0"]) {
      const self = turno(NPM, version);
      browser(NPM, version);
      expect(await finish({ self, install: { method: "npm", root: self } })).toEqual({ out: [], ran: [], ok: true });
    }
  });

  it("upgrade --finish does the rest when the update fails, then exits 1", async () => {
    const self = turno();
    browser(NPM, "0.19.0");
    const io = fakeIo(sb.env);
    const code = await finishUpgrade(io, {
      sync: "no",
      browser: { self, install: { method: "npm", root: self }, globalFolder: npmOnly, run: () => 1 },
    });
    expect(code).toBe(1);
    expect(io.errors).toContain(
      "turno: npm failed (exit 1); update turno-browser by hand: npm install --global turno-browser@0.30.0",
    );
    expect(readFileSync(join(paths(sb.env).state, "version"), "utf8").trim()).toBe(packageInfo().version);
  });

  it("upgrade --dry-run says what --finish will do with turno-browser", async () => {
    const self = turno();
    browser(NPM, "0.19.0");
    const registry = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: "99.0.0", devDependencies: { "turno-browser": "0.40.0" } }));
    });
    await new Promise<void>((r) => registry.listen(0, "127.0.0.1", r));
    try {
      const env = { ...sb.env, TURNO_REGISTRY: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` };
      const io = fakeIo(env);
      const code = await runUpgrade(["--dry-run"], io, {
        install: { method: "npm", root: self },
        browser: { self, globalFolder: npmOnly },
      });
      expect(code).toBe(0);
      expect(io.lines).toContain("$ npm install --global turno-cli@99.0.0");
      expect(io.lines.at(-1)).toMatch(
        /is older than 0\.40\.0, which the new turno was published with; turno upgrade --finish updates it: npm install --global turno-browser@0\.40\.0$/,
      );
    } finally {
      registry.close();
    }
  });
});

describe("upgrade when turno is the newest and turno-browser is not", () => {
  /** A registry where turno-cli's tags answer this turno's version, and turno-browser's `tags`. */
  async function withRegistry(
    tags: Record<string, string>,
    body: (env: NodeJS.ProcessEnv, asked: string[]) => Promise<void>,
    /** The `turnoApi` each turno-browser tag declares; a tag left out declares none. */
    apis: Record<string, { major: number; minor: number }> = {},
  ): Promise<void> {
    const asked: string[] = [];
    const registry = createServer((req, res) => {
      asked.push(req.url ?? "");
      const [, name, tag] = (req.url ?? "").split("/");
      const version = name === "turno-cli" ? packageInfo().version : tags[tag ?? ""];
      if (!version) res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      const turnoApi = name === "turno-cli" ? undefined : apis[tag ?? ""];
      res.end(JSON.stringify(version ? { version, ...(turnoApi ? { turnoApi } : {}) } : { error: "not found" }));
    });
    await new Promise<void>((r) => registry.listen(0, "127.0.0.1", r));
    try {
      const port = (registry.address() as AddressInfo).port;
      await body({ ...sb.env, TURNO_REGISTRY: `http://127.0.0.1:${port}` }, asked);
    } finally {
      registry.close();
    }
  }

  async function upgrade(
    env: NodeJS.ProcessEnv,
    args: string[],
    self: string,
    method: "npm" | "pnpm" = "npm",
    status = 0,
  ) {
    const ran: string[][] = [];
    const io = fakeIo(env);
    const code = await runUpgrade(args, io, {
      install: { method, root: self },
      browser: {
        self,
        globalFolder: npmOnly,
        run: (step) => {
          ran.push(step);
          return status;
        },
      },
    });
    return { code, ran, lines: io.lines, errors: io.errors };
  }

  const newest = `turno ${packageInfo().version} is already the newest on latest`;
  const LOOKUP_FAILED = "turno-browser: could not ask the registry for its newest version (registry answered HTTP 404)";

  it("updates an older turno-browser to the newest on the channel, with turno's tool", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.1" }, async (env) => {
      const r = await upgrade(env, [], self);
      expect(r.code).toBe(0);
      expect(r.ran).toEqual([["npm", "install", "--global", "turno-browser@0.21.1"]]);
      expect(r.lines[0]).toBe(newest);
      expect(r.lines[1]).toMatch(
        /^turno-browser 0\.21\.0 in .* is older than 0\.21\.1, the newest on latest; updating it$/,
      );
      expect(r.lines).toContain("$ npm install --global turno-browser@0.21.1");
    });
  });

  it("installs a newest turno-browser whose API is the same major and the same or a newer minor", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    for (const turnoApi of [BROWSER_API, { major: BROWSER_API.major, minor: BROWSER_API.minor + 1 }]) {
      await withRegistry(
        { latest: "0.21.1" },
        async (env) => {
          const r = await upgrade(env, [], self);
          expect(r.ran).toEqual([["npm", "install", "--global", "turno-browser@0.21.1"]]);
        },
        { latest: turnoApi },
      );
    }
  });

  it("installs nothing, and says why in one line, when the newest turno-browser has another API major", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    const apis = { latest: { major: BROWSER_API.major + 1, minor: 0 } };
    await withRegistry(
      { latest: "0.22.0" },
      async (env) => {
        const r = await upgrade(env, [], self);
        expect([r.code, r.ran]).toEqual([0, []]);
        expect(r.lines).toEqual([
          newest,
          `turno-browser 0.22.0 has browser API ${BROWSER_API.major + 1}.0, and this turno needs ${BROWSER_API.major}.${BROWSER_API.minor} or a newer minor of ${BROWSER_API.major}: not installing it`,
        ]);
      },
      apis,
    );
  });

  it("installs nothing when the newest turno-browser has the same major and a lower minor", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry(
      { latest: "0.21.1" },
      async (env) => {
        const r = await upgrade(env, [], self);
        expect([r.code, r.ran]).toEqual([0, []]);
        expect(r.lines[1]).toMatch(/^turno-browser 0\.21\.1 has browser API 1\.18,/);
      },
      { latest: OLD_API },
    );
  });

  it("--check names the turno-browser it will not install, and --json carries the reason", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry(
      { latest: "0.22.0" },
      async (env) => {
        let r = await upgrade(env, ["--check"], self);
        expect([r.code, r.ran]).toEqual([0, []]);
        expect(r.lines).toEqual([
          `turno ${packageInfo().version} is the newest on latest; turno-browser 0.22.0 has browser API ${BROWSER_API.major + 1}.0, and this turno needs ${BROWSER_API.major}.${BROWSER_API.minor} or a newer minor of ${BROWSER_API.major}: not installing it`,
        ]);
        r = await upgrade(env, ["--check", "--json"], self);
        expect(JSON.parse(r.lines.join("\n")).browser).toMatchObject({
          current: "0.21.0",
          latest: "0.22.0",
          updateAvailable: false,
          incompatible: expect.stringContaining("has browser API"),
        });
      },
      { latest: { major: BROWSER_API.major + 1, minor: 0 } },
    );
  });

  it("--dry-run says what it would run, and runs nothing", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.1" }, async (env) => {
      const r = await upgrade(env, ["--dry-run"], self);
      expect([r.code, r.ran]).toEqual([0, []]);
      expect(r.lines).toEqual([
        newest,
        expect.stringMatching(
          /, the newest on latest; turno upgrade updates it: npm install --global turno-browser@0\.21\.1$/,
        ),
      ]);
    });
  });

  it("asks the channel it is given", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.0", next: "0.22.0" }, async (env, asked) => {
      const r = await upgrade(env, ["--channel", "next"], self);
      expect(r.ran).toEqual([["npm", "install", "--global", "turno-browser@0.22.0"]]);
      expect(asked).toEqual(["/turno-cli/next", "/turno-browser/next"]);
    });
  });

  it("keeps the refusals: another tool's copy gets the command printed", async () => {
    const self = turno("pnpm-home/global/v11/aaa-0/node_modules");
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.1" }, async (env) => {
      const r = await upgrade(env, [], self, "pnpm");
      expect([r.code, r.ran]).toEqual([0, []]);
      expect(r.lines.at(-1)).toMatch(/; update it: npm install --global turno-browser@0\.21\.1$/);
    });
  });

  it("exits 1 when the update fails", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.1" }, async (env) => {
      const r = await upgrade(env, [], self, "npm", 1);
      expect(r.code).toBe(1);
      expect(r.errors).toContain(
        "turno: npm failed (exit 1); update turno-browser by hand: npm install --global turno-browser@0.21.1",
      );
    });
  });

  it("does only what it did before when turno-browser is the newest, newer or missing, and says so when the registry does not know it", async () => {
    const self = turno();
    await withRegistry({ latest: "0.21.1" }, async (env, asked) => {
      // Not installed: the registry is not asked about it.
      expect(await upgrade(env, [], self)).toEqual({ code: 0, ran: [], lines: [newest], errors: [] });
      expect(asked).toEqual(["/turno-cli/latest"]);
      for (const version of ["0.21.1", "0.22.0"]) {
        browser(NPM, version);
        expect(await upgrade(env, [], self)).toEqual({ code: 0, ran: [], lines: [newest], errors: [] });
      }
    });
    browser(NPM, "0.21.0");
    await withRegistry({}, async (env) => {
      expect(await upgrade(env, [], self)).toEqual({ code: 0, ran: [], lines: [newest], errors: [LOOKUP_FAILED] });
    });
  });

  it("--to keeps naming turno's version and leaves turno-browser alone", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.1" }, async (env, asked) => {
      const r = await upgrade(env, ["--dry-run", "--to", "1.2.3"], self);
      expect([r.code, r.ran, r.lines, asked]).toEqual([0, [], ["$ npm install --global turno-cli@1.2.3"], []]);
    });
  });

  it("compares prereleases on --channel next by semver precedence, and never offers a lower one", async () => {
    const self = turno();
    browser(NPM, "0.22.0-rc-1");
    await withRegistry({ next: "0.22.0-rc-2" }, async (env) => {
      const v = packageInfo().version;
      let r = await upgrade(env, ["--check", "--channel", "next"], self);
      expect(r.lines).toEqual([
        `turno ${v} is the newest on next; turno-browser 0.22.0-rc-2 is available (you have 0.22.0-rc-1): turno upgrade --channel next`,
      ]);
      r = await upgrade(env, ["--check", "--channel", "next", "--json"], self);
      expect(JSON.parse(r.lines.join("\n")).browser).toEqual({
        current: "0.22.0-rc-1",
        latest: "0.22.0-rc-2",
        updateAvailable: true,
      });
      // A prerelease is never installed: the command is printed, as by --finish.
      r = await upgrade(env, ["--dry-run", "--channel", "next"], self);
      expect([r.code, r.ran]).toEqual([0, []]);
      expect(r.lines).toEqual([
        `turno ${v} is already the newest on next`,
        expect.stringMatching(
          /may be older than 0\.22\.0-rc-2, the newest on next \(a prerelease is not compared\); update it: npm install --global turno-browser@0\.22\.0-rc-2$/,
        ),
      ]);
      browser(NPM, "0.22.0-rc-3");
      r = await upgrade(env, ["--check", "--channel", "next", "--json"], self);
      expect(JSON.parse(r.lines.join("\n")).browser).toMatchObject({ updateAvailable: false });
      expect((await upgrade(env, ["--channel", "next"], self)).lines).toEqual([
        `turno ${v} is already the newest on next`,
      ]);
    });
  });

  it("--check says so in one line, and --json has browser null, when only the turno-browser lookup fails", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({}, async (env) => {
      let r = await upgrade(env, ["--check"], self);
      expect([r.code, r.lines, r.errors]).toEqual([
        0,
        [`turno ${packageInfo().version} is the newest on latest`],
        [LOOKUP_FAILED],
      ]);
      r = await upgrade(env, ["--check", "--json"], self);
      expect([r.code, r.errors]).toEqual([0, [LOOKUP_FAILED]]);
      expect(JSON.parse(r.lines.join("\n"))).toMatchObject({ updateAvailable: false, error: null, browser: null });
    });
    // Not installed: nothing is asked and nothing is said.
    await rm(join(sb.home, NPM, "turno-browser"), { recursive: true });
    await withRegistry({}, async (env) => {
      expect((await upgrade(env, ["--check"], self)).errors).toEqual([]);
    });
  });

  it("--check names the turno-browser update, and --json adds it in a field of its own", async () => {
    const self = turno();
    browser(NPM, "0.21.0");
    await withRegistry({ latest: "0.21.1" }, async (env) => {
      let r = await upgrade(env, ["--check"], self);
      expect([r.code, r.ran]).toEqual([0, []]);
      expect(r.lines).toEqual([
        `turno ${packageInfo().version} is the newest on latest; turno-browser 0.21.1 is available (you have 0.21.0): turno upgrade`,
      ]);
      r = await upgrade(env, ["--check", "--json"], self);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.lines.join("\n"))).toMatchObject({
        current: packageInfo().version,
        latest: packageInfo().version,
        updateAvailable: false,
        error: null,
        browser: { current: "0.21.0", latest: "0.21.1", updateAvailable: true },
      });
      browser(NPM, "0.21.1");
      r = await upgrade(env, ["--check"], self);
      expect(r.lines).toEqual([`turno ${packageInfo().version} is the newest on latest`]);
    });
  });
});
