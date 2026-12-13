import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserFunctions } from "../../src/api.js";
import type { BackgroundTabs } from "../../src/client.js";
import { type Sandbox, sandbox } from "../helpers/sandbox.js";
import { cli, fakeIo, real } from "./helpers.js";

/** `turno-browser tabs <id>` and `sessions <id>`: a read of the background server, never a session. */

let sb: Sandbox;
let api: BrowserFunctions;
beforeEach(async () => {
  sb = sandbox();
  const own = await real();
  const never = () => {
    throw new Error("a read opened a session or started a server");
  };
  api = { ...own, openBackgroundSession: never, startBackground: never };
  api.addIdentity("work", sb.env);
});
afterEach(() => sb.cleanup());

const read = {
  sharing: "tabs",
  tabs: [
    { index: 0, url: "https://a.example/", title: "A", parked: false, session: "aaaa1111", held: true, idleMs: 12_000 },
    { index: 1, url: "about:blank", title: "", parked: false, session: "bbbb2222", held: false, idleMs: 180_000 },
    { index: 2, url: "https://c.example/", title: "C", parked: true, session: null, held: false, idleMs: null },
  ],
  sessions: [{ id: "aaaa1111", owner: process.pid, idleMs: 0, calls: 1, lease: false }],
} as Omit<BackgroundTabs, "state">;

function withRead(r: Omit<BackgroundTabs, "state"> | undefined): BrowserFunctions {
  return { ...api, backgroundTabs: async () => (r ? ({ state: {}, ...r } as BackgroundTabs) : undefined) };
}

describe("turno-browser tabs and sessions", () => {
  it("lists each tab with its session, owner process and idle time; an ended session says so", async () => {
    const io = fakeIo(sb.env);
    expect(await cli(withRead(read)).command.run(["tabs", "work"], io)).toBe(0);
    expect(io.lines[0]).toMatch(
      /^0 {2}https:\/\/a\.example\/ {2}"A" {2}session aaaa1111 \(\S+, pid \d+, holds it\) {2}idle 12s$/,
    );
    expect(io.lines.slice(1)).toEqual([
      "1  about:blank  session bbbb2222 (ended)  idle 3m",
      '2  https://c.example/ (parked)  "C"  no session',
    ]);
    const json = fakeIo(sb.env);
    expect(await cli(withRead(read)).command.run(["tabs", "work", "--json"], json)).toBe(0);
    expect(JSON.parse(json.lines.join("\n"))).toHaveLength(3);
  });

  it("lists the sessions with their owner process, calls and tabs", async () => {
    const io = fakeIo(sb.env);
    expect(await cli(withRead(read)).command.run(["sessions", "work"], io)).toBe(0);
    expect(io.lines).toEqual([expect.stringMatching(/^aaaa1111 {2}\S+ \(pid \d+\) {2}running 1 call {2}1 tab$/)]);
    const json = fakeIo(sb.env);
    expect(await cli(withRead(read)).command.run(["sessions", "work", "--json"], json)).toBe(0);
    expect(JSON.parse(json.lines.join("\n"))).toEqual([
      expect.objectContaining({ id: "aaaa1111", owner: process.pid, calls: 1, tabs: 1, command: expect.any(String) }),
    ]);
  });

  it("closes first, then lists what stays open; a tab that would not close fails the command", async () => {
    const [, blank, parked] = read.tabs;
    const asked: unknown[] = [];
    const fake = (failed: boolean, refused?: string, closedFirst = false): BrowserFunctions => ({
      ...withRead({ ...read, tabs: [read.tabs[0]!, parked!] }),
      closeBackgroundTabs: async (_id, what) => {
        asked.push(what);
        if (refused) return { closed: closedFirst ? [blank!] : [], failed: [], refused };
        return { closed: [blank!], failed: failed ? [{ row: parked!, error: "boom" }] : [] };
      },
    });
    const io = fakeIo(sb.env);
    expect(await cli(fake(false)).command.run(["tabs", "work", "--close-blank"], io)).toBe(0);
    expect(asked).toEqual([{ blank: true, ended: false }]);
    expect(io.lines[0]).toBe("closed 1  about:blank  session bbbb2222 (ended)  idle 3m");
    expect(io.lines).toHaveLength(3);
    const bad = fakeIo(sb.env);
    expect(await cli(fake(true)).command.run(["tabs", "work", "--close-ended", "--json"], bad)).toBe(1);
    // A closed tab's number may belong to another tab now: its row has none.
    expect(
      JSON.parse(bad.lines.join("\n")).map((t: { closed: boolean; index: number | null }) => [t.closed, t.index]),
    ).toEqual([
      [true, null],
      [false, 0],
      [false, 2],
    ]);
    expect(bad.errors).toEqual(["turno-browser: could not close tab 2 (https://c.example/): boom"]);
    const held = fakeIo(sb.env);
    expect(
      await cli(fake(false, "session aaaa1111 holds the browser")).command.run(["tabs", "work", "--close-blank"], held),
    ).toBe(1);
    expect(held.errors).toEqual(["turno-browser: closed nothing: session aaaa1111 holds the browser"]);
    // Refused after a close: the closed row is listed, and the error says it stopped.
    const midway = fakeIo(sb.env);
    expect(
      await cli(fake(false, "session aaaa1111 holds the browser", true)).command.run(
        ["tabs", "work", "--close-blank"],
        midway,
      ),
    ).toBe(1);
    expect(midway.lines[0]).toBe("closed 1  about:blank  session bbbb2222 (ended)  idle 3m");
    expect(midway.errors).toEqual(["turno-browser: stopped closing: session aaaa1111 holds the browser"]);
    await expect(cli(api).command.run(["sessions", "work", "--close-blank"], fakeIo(sb.env))).rejects.toThrow();
  });

  it("says nothing is open when no background server runs, and starts none", async () => {
    const io = fakeIo(sb.env);
    expect(await cli(withRead(undefined)).command.run(["tabs", "work"], io)).toBe(0);
    expect(io.lines).toEqual([
      'No background server of "work" runs, so it has nothing open (turno-browser do work <action> starts one).',
    ]);
    // The real read too: no server runs in the sandbox, and none starts.
    expect(await cli(api).command.run(["sessions", "work"], fakeIo(sb.env))).toBe(0);
    expect(api.backgroundStatus("work", { env: sb.env })).toBeUndefined();
  });
});
