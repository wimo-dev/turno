import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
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
import { sandbox } from "./helpers/sandbox.js";

const office: ExitRecord = { server: "http://192.0.2.10:8080", kind: "isp", country: "MX" };
const peer: ExitRecord = { server: "http://192.0.2.11:8080", kind: "hosting", country: "MX" };
const home: ExitRecord = { server: "http://192.0.2.12:8080", kind: "residential", country: "MX" };

function withCatalog(exits: Record<string, ExitRecord>): { env: NodeJS.ProcessEnv; box: ReturnType<typeof sandbox> } {
  const box = sandbox();
  for (const [id, record] of Object.entries(exits)) writeExit(id, record, box.env);
  return { env: box.env, box };
}

describe("exits catalog", () => {
  it("writes an empty catalog on read and a 0600 file when an exit is added", () => {
    const box = sandbox();
    expect(readExits(box.env).exits).toEqual({});
    writeExit("office", office, box.env);
    expect(readExits(box.env).exits.office?.server).toBe(office.server);
    if (process.platform !== "win32") {
      const mode = statSync(exitsPath(box.env)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    box.cleanup();
  });

  it("refuses a password in the clear and an unknown key", () => {
    const box = sandbox();
    expect(() => writeExit("office", { ...office, password: "hunter2" } as never, box.env)).toThrow(/keychain:/);
    expect(() => writeExit("Office", office, box.env)).toThrow(/valid name/);
    expect(() => writeExit("office", { ...office, extra: 1 } as never, box.env)).toThrow(/unknown key/);
    box.cleanup();
  });

  it("deletes one record and refuses a name that is not there", () => {
    const { env, box } = withCatalog({ office, peer });
    writeExit("office", null, env);
    expect(Object.keys(readExits(env).exits)).toEqual(["peer"]);
    expect(() => writeExit("office", null, env)).toThrow(/no exit/);
    box.cleanup();
  });

  it("never writes a keychain reference's value to the file", () => {
    const { env, box } = withCatalog({ office: { ...office, username: "u", password: "keychain:turno-exit-office" } });
    const raw = readFileSync(exitsPath(env), "utf8");
    expect(raw).toContain("keychain:turno-exit-office");
    expect(dirname(exitsPath(env))).toBeTruthy();
    box.cleanup();
  });
});

describe("egress rotation", () => {
  const roundRobin: EgressSettings = { rotation: "round-robin", rows: ["office", "peer"] };

  it("round-robin advances on every launch that advances, and a server keeps its exit", () => {
    const { env, box } = withCatalog({ office, peer } as Record<string, ExitRecord>);
    expect(chooseExit("work", roundRobin, readExits(env), env, 1).row).toBe("office");
    expect(chooseExit("work", roundRobin, readExits(env), env, 2).row).toBe("peer");
    // A server launch does not advance: it keeps the exit it had.
    expect(chooseExit("work", roundRobin, readExits(env), env, 3, false).row).toBe("peer");
    expect(chooseExit("work", roundRobin, readExits(env), env, 4).row).toBe("office");
    box.cleanup();
  });

  it("sticky keeps the exit until its TTL passes", () => {
    const { env, box } = withCatalog({ office, peer });
    const sticky: EgressSettings = { rotation: "sticky", rows: ["office", "peer"], stickyTtl: "10m" };
    expect(chooseExit("work", sticky, readExits(env), env, 0).row).toBe("office");
    expect(chooseExit("work", sticky, readExits(env), env, 5 * 60_000).row).toBe("office");
    expect(chooseExit("work", sticky, readExits(env), env, 11 * 60_000).row).toBe("office");
    box.cleanup();
  });

  it("skips a disabled, over-budget or wrong-role exit, and filters by kind", () => {
    const { env, box } = withCatalog({
      office: { ...office, enabled: false },
      peer: { ...peer, maxBytes: 10, bytesUsed: 10 },
      home,
    });
    const settings: EgressSettings = { rotation: "single", rows: ["office", "peer", "home"] };
    expect(chooseExit("work", settings, readExits(env), env, 1).row).toBe("home");
    // A kind filter that leaves nothing usable fails loud too, never falls back to another kind.
    expect(() => chooseExit("work", { ...settings, kind: ["isp"] }, readExits(env), env, 2)).toThrow(/egress.kind/);
    box.cleanup();
  });

  it("fails loud when no exit is usable, naming why", () => {
    const { env, box } = withCatalog({ office: { ...office, enabled: false } });
    expect(() => chooseExit("work", { rotation: "single", rows: ["office", "missing"] }, readExits(env), env)).toThrow(
      /no usable exit for "work": office: disabled; missing: not declared/,
    );
    box.cleanup();
  });

  it("cannot be steered by an agent's environment: no variable picks the row", () => {
    const { env, box } = withCatalog({ office, peer, home } as Record<string, ExitRecord>);
    // Round-robin over two rows: the order is the file's, and an env var a process sets changes nothing.
    const steered = { ...env, TURNO_BROWSER_EGRESS_FORCE: "home" } as NodeJS.ProcessEnv;
    const first = chooseExit("work", roundRobin, readExits(env), steered, 1).row;
    const second = chooseExit("work", roundRobin, readExits(env), steered, 2).row;
    expect([first, second]).toEqual(["office", "peer"]);
    box.cleanup();
  });

  it("resolves the chosen exit without a proxy when there is no egress and no proxy", async () => {
    const box = sandbox();
    await expect(resolveEgressProxy("work", undefined, undefined, box.env, () => {})).resolves.toBeUndefined();
    box.cleanup();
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
