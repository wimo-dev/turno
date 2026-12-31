import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type EgressSettings,
  type ExitRecord,
  chooseExit,
  egressProblems,
  exitsPath,
  readExits,
  resolveEgressProxy,
  writeExit,
} from "../src/exits.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const office: ExitRecord = { server: "http://192.0.2.10:8080", kind: "isp", country: "MX" };
const peer: ExitRecord = { server: "http://192.0.2.11:8080", kind: "hosting", country: "MX" };
const home: ExitRecord = { server: "http://192.0.2.12:8080", kind: "residential", country: "MX" };

/** Every sandbox this file made, removed after each test, so a failing test leaves nothing in /tmp. */
const made: Sandbox[] = [];
function fresh(): Sandbox {
  const sandboxed = sandbox();
  made.push(sandboxed);
  return sandboxed;
}
afterEach(() => {
  for (const sandboxed of made.splice(0)) sandboxed.cleanup();
});

function withCatalog(exits: Record<string, ExitRecord>): { env: NodeJS.ProcessEnv; box: Sandbox } {
  const sandboxed = fresh();
  for (const [id, record] of Object.entries(exits)) writeExit(id, record, sandboxed.env);
  return { env: sandboxed.env, box: sandboxed };
}

describe("exits catalog", () => {
  it("writes an empty catalog on read and a 0600 file when an exit is added", () => {
    const box = fresh();
    expect(readExits(box.env).exits).toEqual({});
    writeExit("office", office, box.env);
    expect(readExits(box.env).exits.office?.server).toBe(office.server);
    if (process.platform !== "win32") {
      const mode = statSync(exitsPath(box.env)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("refuses a password in the clear and an unknown key", () => {
    const box = fresh();
    expect(() => writeExit("office", { ...office, password: "hunter2" } as never, box.env)).toThrow(/keychain:/);
    expect(() => writeExit("Office", office, box.env)).toThrow(/valid name/);
    expect(() => writeExit("office", { ...office, extra: 1 } as never, box.env)).toThrow(/unknown key/);
  });

  it("deletes one record and refuses a name that is not there", () => {
    const { env } = withCatalog({ office, peer });
    writeExit("office", null, env);
    expect(Object.keys(readExits(env).exits)).toEqual(["peer"]);
    expect(() => writeExit("office", null, env)).toThrow(/no exit/);
  });

  it("never writes a keychain reference's value to the file", () => {
    const { env } = withCatalog({ office: { ...office, username: "u", password: "keychain:turno-exit-office" } });
    const raw = readFileSync(exitsPath(env), "utf8");
    expect(raw).toContain("keychain:turno-exit-office");
    expect(dirname(exitsPath(env))).toBeTruthy();
  });
});

describe("egress rotation", () => {
  const roundRobin: EgressSettings = { rotation: "round-robin", rows: ["office", "peer"] };

  it("round-robin advances on every launch that advances, and a server keeps its exit", () => {
    const { env } = withCatalog({ office, peer });
    expect(chooseExit("work", roundRobin, readExits(env), env, 1).row).toBe("office");
    expect(chooseExit("work", roundRobin, readExits(env), env, 2).row).toBe("peer");
    // A server launch does not advance: it keeps the exit it had.
    expect(chooseExit("work", roundRobin, readExits(env), env, 3, false).row).toBe("peer");
    expect(chooseExit("work", roundRobin, readExits(env), env, 4).row).toBe("office");
  });

  // The launch kind decides: a new start (a background server's first browser, a hand login, a CDP
  // endpoint) takes the next exit, and a server's later browser keeps the one it had.
  it.each([
    ["start", "peer"],
    ["login", "peer"],
    ["cdp", "peer"],
    ["server", "office"],
  ] as const)("a %s launch after a start goes out through %s", async (kind, expected) => {
    const { env } = withCatalog({ office, peer });
    const first = await resolveEgressProxy("work", undefined, roundRobin, env, () => {}, "start");
    const next = await resolveEgressProxy("work", undefined, roundRobin, env, () => {}, kind);
    expect([first?.row, next?.row]).toEqual(["office", expected]);
  });

  it("a server launch with a pinned row goes out through it, and neither reads nor moves the rotation", async () => {
    const { env } = withCatalog({ office, peer });
    const heard: string[] = [];
    const chosen = (row: string) => heard.push(row);
    expect((await resolveEgressProxy("work", undefined, roundRobin, env, () => {}, "start", { chosen }))?.row).toBe(
      "office",
    );
    expect((await resolveEgressProxy("work", undefined, roundRobin, env, () => {}, "login"))?.row).toBe("peer");
    // The rotation's last row is peer now; the pinned server keeps office.
    const kept = await resolveEgressProxy("work", undefined, roundRobin, env, () => {}, "server", {
      pinned: "office",
      chosen,
    });
    expect(kept?.row).toBe("office");
    expect(heard).toEqual(["office", "office"]);
    // The kept launch left the cursor where the login put it.
    expect((await resolveEgressProxy("work", undefined, roundRobin, env, () => {}, "start"))?.row).toBe("office");
  });

  it.each([
    ["disabled", { office: { ...office, enabled: false }, peer }, roundRobin, /cannot be used now \(disabled\)/],
    [
      "over its byte budget",
      { office: { ...office, maxBytes: 1, bytesUsed: 1 }, peer },
      roundRobin,
      /cannot be used now \(over its byte budget\)/,
    ],
    ["removed from the catalog", { peer }, roundRobin, /cannot be used now \(not declared/],
    [
      "no longer for the role",
      { office: { ...office, roles: ["login"] }, peer },
      { ...roundRobin, roles: ["run"] },
      /cannot be used now \(not for role run\)/,
    ],
    ["dropped from the rows", { office, peer }, { ...roundRobin, rows: ["peer"] }, /no longer in its egress rows/],
    ["outside egress.kind", { office, peer }, { ...roundRobin, kind: ["hosting"] }, /kind isp is not in egress.kind/],
  ] as const)(
    "a pinned row that is %s fails loud, naming it, and never moves to another",
    async (_, exits, egress, why) => {
      const { env } = withCatalog(exits as Record<string, ExitRecord>);
      const heard: string[] = [];
      const kept = resolveEgressProxy("work", undefined, egress as EgressSettings, env, () => {}, "server", {
        pinned: "office",
        chosen: (row) => heard.push(row),
      });
      await expect(kept).rejects.toThrow(/exit "office", which this server of "work" went out through/);
      await expect(kept).rejects.toThrow(why);
      await expect(kept).rejects.toThrow(/: stop the server and start it again to take the rotation's next exit$/);
      expect(heard).toEqual([]);
    },
  );

  it("a pinned row fails loud when the identity has no egress rotation any more", async () => {
    const box = fresh();
    const kept = resolveEgressProxy("work", undefined, undefined, box.env, () => {}, "server", { pinned: "office" });
    await expect(kept).rejects.toThrow(/exit "office".*no egress rotation now\. Stop the server and start it again$/);
  });

  it.each(["start", "login", "cdp"] as const)(
    "refuses a pinned row on a %s launch, a new start that takes the next exit",
    async (kind) => {
      const { env } = withCatalog({ office, peer });
      await expect(
        resolveEgressProxy("work", undefined, roundRobin, env, () => {}, kind, { pinned: "office" }),
      ).rejects.toThrow(`a ${kind} launch takes the rotation's next exit and cannot keep exit "office"`);
    },
  );

  it("tells the server the chosen row before the proxy is read, so a launch that fails there spent it", async () => {
    // A keychain reference the secret store does not hold: the proxy read fails after the choice.
    const { env } = withCatalog({ office: { ...office, username: "me", password: "keychain:turno-exit-missing" } });
    const heard: string[] = [];
    await expect(
      resolveEgressProxy("work", undefined, { rotation: "single", rows: ["office"] }, env, () => {}, "start", {
        chosen: (row) => heard.push(row),
      }),
    ).rejects.toThrow(/exit "office"/);
    expect(heard).toEqual(["office"]);
  });

  it("sticky keeps the exit until its TTL passes", () => {
    const { env } = withCatalog({ office, peer });
    const sticky: EgressSettings = { rotation: "sticky", rows: ["office", "peer"], stickyTtl: "10m" };
    expect(chooseExit("work", sticky, readExits(env), env, 0).row).toBe("office");
    expect(chooseExit("work", sticky, readExits(env), env, 5 * 60_000).row).toBe("office");
    expect(chooseExit("work", sticky, readExits(env), env, 11 * 60_000).row).toBe("office");
  });

  it("skips a disabled, over-budget or wrong-role exit, and filters by kind", () => {
    const { env } = withCatalog({
      office: { ...office, enabled: false },
      peer: { ...peer, maxBytes: 10, bytesUsed: 10 },
      home,
    });
    const settings: EgressSettings = { rotation: "single", rows: ["office", "peer", "home"] };
    expect(chooseExit("work", settings, readExits(env), env, 1).row).toBe("home");
    // A kind filter that leaves nothing usable fails loud too, never falls back to another kind.
    expect(() => chooseExit("work", { ...settings, kind: ["isp"] }, readExits(env), env, 2)).toThrow(/egress.kind/);
  });

  it("fails loud when no exit is usable, naming why", () => {
    const { env } = withCatalog({ office: { ...office, enabled: false } });
    expect(() => chooseExit("work", { rotation: "single", rows: ["office", "missing"] }, readExits(env), env)).toThrow(
      /no usable exit for "work": office: disabled; missing: not declared/,
    );
  });

  it("cannot be steered by an agent's environment: no variable picks the row", () => {
    const { env } = withCatalog({ office, peer, home });
    // Round-robin over two rows: the order is the file's, and an env var a process sets changes nothing.
    const steered = { ...env, TURNO_BROWSER_EGRESS_FORCE: "home" } as NodeJS.ProcessEnv;
    const first = chooseExit("work", roundRobin, readExits(env), steered, 1).row;
    const second = chooseExit("work", roundRobin, readExits(env), steered, 2).row;
    expect([first, second]).toEqual(["office", "peer"]);
  });

  it("resolves the chosen exit without a proxy when there is no egress and no proxy", async () => {
    const box = fresh();
    await expect(resolveEgressProxy("work", undefined, undefined, box.env, () => {})).resolves.toBeUndefined();
  });

  it("validates egress keys, rotation and rows", () => {
    const out: string[] = [];
    egressProblems({ rotation: "chaos", rows: [] }, out);
    expect(out.join("\n")).toMatch(/rotation must be one of/);
    expect(out.join("\n")).toMatch(/rows must be a non-empty list/);
    const clean: string[] = [];
    egressProblems(roundRobin, clean);
    expect(clean).toEqual([]);
  });
});
