import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describeShape, applyShape, switchRefusal, writeLaunchRecord, readLaunchRecord } from "../src/shapes.js";
import { networkEngineClash } from "../src/network.js";
import { resolveDefaults } from "../src/defaults.js";
import { effectiveSettings, proxyInUse } from "../src/effective.js";
import { chooseExit, exitRecordProblems, launchKindOf, readExits, writeExit } from "../src/exits.js";
import { exitsCommand } from "../src/cli/exits.js";
import { ctx, fakeIo, real } from "./cli/helpers.js";
import { show } from "../src/cli/identity.js";
import { patchProblems, readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { sandbox } from "./helpers/sandbox.js";

describe("the engine a launch can and cannot run", () => {
  it("counts egress and shape as asked-for network and client settings", () => {
    for (const engine of ["attach", "lightpanda"])
      expect(networkEngineClash(engine, { egress: { rotation: "single", rows: ["a"] } })).toMatch(/egress/);
    for (const engine of ["attach", "lightpanda"])
      expect(networkEngineClash(engine, { shape: { profile: "x.json" } })).toMatch(/shape/);
    // camoufox runs a proxy and an egress exit; it only refuses the coherent user agent.
    expect(networkEngineClash("camoufox", { egress: { rotation: "single", rows: ["a"] } })).toBeUndefined();
    expect(networkEngineClash("chrome", { egress: { rotation: "single", rows: ["a"] } })).toBeUndefined();
  });
});

describe("webkit and camoufox refuse what they cannot run, one test per engine", () => {
  const rotation = { rotation: "single" as const, rows: ["office"] };
  const shape = { profile: "bench.json" };
  const engineOf = (settings: Parameters<typeof networkEngineClash>[1], engine: string) =>
    networkEngineClash(engine, settings);

  it("webkit refuses an exit rotation, naming the engine", () => {
    const why = engineOf({ egress: rotation }, "webkit");
    expect(why).toMatch(/engine "webkit"/);
    expect(why).toMatch(/go out directly/);
  });
  it("webkit refuses a shape, naming the engine", () => {
    expect(engineOf({ shape }, "webkit")).toMatch(/shape does not go with engine "webkit"/);
  });
  it("camoufox refuses a shape, naming the engine", () => {
    expect(engineOf({ shape }, "camoufox")).toMatch(/shape does not go with engine "camoufox"/);
  });
  it("defaults never falls back to the system's proxy for an egress identity", () => {
    // resolveDefaults runs the default `proxy()`: with a system proxy set, an egress identity's
    // proxy is the identity's own, not the system's.
    const system = { server: "http://192.0.2.50:8080" } as never;
    const egress = resolveDefaults(
      { created: "", updated: "", egress: rotation },
      { identity: true, engine: "chrome", systemProxy: system },
    );
    expect(egress.proxy.value).toBe(true);
    expect(egress.proxy.origin.from).toBe("file");
    // Without one, the system's proxy is still reported, so the change is only about egress.
    const plain = resolveDefaults(
      { created: "", updated: "" },
      { identity: true, engine: "chrome", systemProxy: system },
    );
    expect(plain.proxy.origin.from).not.toBe("file");
  });
});

describe("a shape profile's extra switches", () => {
  it("refuses the network, site-isolation, extension and user-agent switches, in both forms", () => {
    for (const bad of [
      "--host-resolver-rules=MAP x 192.0.2.11",
      "--proxy-auto-detect",
      "--winhttp-proxy-resolver",
      "--dns-over-https-templates=https://x",
      "--dns-over-https-mode=secure",
      "--ignore-certificate-errors",
      "--ignore-certificate-errors-spki-list=abc",
      "--disable-site-isolation-trials",
      "--disable-features=IsolateOrigins,site-per-process",
      "--disable-web-security",
      "--no-sandbox",
      "--remote-debugging-port 9222",
      "--remote-allow-origins=*",
      "--load-extension=/tmp/x",
      "--disable-extensions-except=/tmp/x",
      "--user-agent=bench",
      "--user-data-dir=/tmp/p",
      "--PROXY-SERVER=http://x:1",
    ])
      expect(switchRefusal(bad), bad).toBeDefined();
  });

  it("allows the rest", () => {
    for (const ok of ["--disable-gpu", "--lang=es-MX", "--disable-features=MetricsReporting"])
      expect(switchRefusal(ok)).toBeUndefined();
  });

  it("applies what it reports: window, locale and humanize", () => {
    const shape = applyShape({ window: "window", locale: "pt-BR", humanize: "full" }, undefined);
    expect(shape.headless).toBe(false);
    expect(shape.locale).toBe("pt-BR");
    expect(shape.humanize).toBe("full");
    expect(
      describeShape({ userAgent: undefined, engine: "chrome", headless: false, locale: "pt-BR", humanize: "full" }),
    ).toMatchObject({ window: "window", locale: "pt-BR", humanize: "full", userAgent: "off" });
  });
});

describe("the launch record and what show reports", () => {
  it("records and reads the shape and exit a launch used", () => {
    const box = sandbox();
    try {
      writeLaunchRecord(
        "work",
        {
          at: new Date(0).toISOString(),
          engine: "chrome",
          exit: "office",
          shape: describeShape({ userAgent: "coherent", engine: "chrome", headless: true }),
        },
        box.env,
      );
      const r = readLaunchRecord("work", box.env);
      expect(r?.exit).toBe("office");
      expect(r?.shape?.window).toBe("headless");
    } finally {
      box.cleanup();
    }
  });

  it("proxyInUse reports the rotation and the last exit, not the exit server", () => {
    const box = sandbox();
    try {
      writeExit("office", { server: "http://192.0.2.10:8080" }, box.env);
      const settings = { created: "", updated: "", egress: { rotation: "round-robin" as const, rows: ["office"] } };
      const eff = effectiveSettings("work", { env: box.env });
      // Before any launch the rotation still reports itself, with no exit used.
      const before = proxyInUse(settings, eff, box.env, undefined, "work");
      expect(before).toMatchObject({ egress: { rotation: "round-robin", rows: ["office"] } });
      expect(before).not.toHaveProperty("egress.lastUsed");
      expect(before).not.toHaveProperty("server");
    } finally {
      box.cleanup();
    }
  });
});

describe("the launch record is what browser_shape reports", () => {
  it("carries the rotation and rows the launch ran with, so a later edit does not rewrite it", () => {
    const box = sandbox();
    try {
      const record = {
        at: "2026-12-29T00:00:00.000Z",
        engine: "chrome",
        exit: "office",
        egress: { rotation: "round-robin", rows: ["office", "peer"], used: "office" },
        shape: describeShape({ userAgent: "coherent", engine: "chrome", headless: true }),
      };
      writeLaunchRecord("work", record, box.env);
      // The files change after the launch; the record still says what the launch did.
      writeExit("office", { server: "http://192.0.2.10:8080" }, box.env);
      expect(readLaunchRecord("work", box.env)?.egress).toEqual(record.egress);
    } finally {
      box.cleanup();
    }
  });
});

describe("secrets cannot slip in", () => {
  it("refuses a server with userinfo even when the URL does not parse (a bad port)", () => {
    for (const server of ["http://u:p@h:99999", "http://u:p@h:80x", "socks5://u:p@192.0.2.10:1080"])
      expect(exitRecordProblems("office", { server }).join(" ")).toMatch(/user name or password in the URL/);
  });

  it("says the server URL could not be read for a URL without userinfo that does not parse", () => {
    expect(exitRecordProblems("office", { server: "http://h:99999" }).join(" ")).toMatch(
      /the server URL could not be read/,
    );
  });

  it("keeps a password out of exits ls and the no-usable-exit error", async () => {
    const box = sandbox();
    try {
      box.write(
        ".local/share/turno/browser/exits.json",
        JSON.stringify({
          version: 1,
          exits: {
            office: { server: "http://192.0.2.10:8080", username: "me", password: "keychain:turno-exit-office" },
          },
        }),
      );
      const io = fakeIo(box.env);
      await exitsCommand(ctx(undefined as never)).run(["ls", "--json"], io);
      const printed = io.lines.join("\n");
      expect(printed).not.toContain("keychain:");
      expect(printed).not.toContain("turno-exit-office");
      expect(() => chooseExit("work", { rotation: "single", rows: ["absent"] }, readExits(box.env), box.env)).toThrow(
        /no usable exit for "work"/,
      );
    } finally {
      box.cleanup();
    }
  });
});

describe("switch spellings", () => {
  it("refuses the single-dash, leading-space, slash, site-per-process and host-rules forms", () => {
    for (const bad of [
      "-proxy-server=http://x",
      " --proxy-server=x",
      "/proxy-server=x",
      "--disable-features=SitePerProcess",
      "--disable-features=IsolateOrigins<Foo:Trial",
      "--host-rules=MAP x y",
      "--no-zygote",
    ])
      expect(switchRefusal(bad), bad).toBeDefined();
  });
});

describe("a setting cannot lock an identity", () => {
  it("refuses set --egress on WebKit and set --shape on Camoufox before writing", () => {
    const box = sandbox();
    try {
      for (const [engine, patch] of [
        ["webkit", { egress: { rotation: "single", rows: ["office"] } }],
        ["camoufox", { shape: { profile: "bench.json" } }],
      ] as const) {
        writeExit("office", { server: "http://192.0.2.10:8080" }, box.env);
        const before = writeIdentitySettings(`lock-${engine}`, { engine }, box.env);
        expect(() => writeIdentitySettings(`lock-${engine}`, patch as never, box.env)).toThrow(
          new RegExp(`engine "${engine}"`),
        );
        // Nothing was written: the file still says what it said.
        expect(readIdentitySettings(`lock-${engine}`, box.env)).toEqual(before);
      }
    } finally {
      box.cleanup();
    }
  });

  it("opens a WebKit identity with a proxy that 0.30.0 wrote, warns about it, and undoes it", async () => {
    const box = sandbox();
    const api = await real();
    try {
      // The 0.30.0 file, written straight to disk at that release's format (20): a clash this build
      // never produced.
      mkdirSync(join(box.home, ".local/share/turno/browser/identities/legacy"), { recursive: true });
      box.write(
        ".local/share/turno/browser/identities/legacy.json",
        JSON.stringify({
          version: 20,
          engine: "webkit",
          proxy: { server: "http://192.0.2.10:8080" },
          created: "2026-12-01T00:00:00.000Z",
          updated: "2026-12-01T00:00:00.000Z",
        }),
      );
      // It reads (so it opens), and the catalog of problems does not refuse it.
      const legacy = readIdentitySettings("legacy", box.env);
      expect(legacy?.engine).toBe("webkit");
      // show and doctor warn about it, naming the clash, before a browser is started.
      const shown = fakeIo(box.env);
      show(ctx(api), "legacy", [], shown);
      expect(shown.lines.join("\n")).toMatch(/does not go with engine "webkit"/);
      // An edit of the legacy file is refused before it is written, and says why; that is what
      // stops a second broken state from being saved. An empty identity has no such clash.
      expect(patchProblems(legacy, { timezone: "UTC" }, box.env).join()).toMatch(/engine "webkit"/);
      expect(patchProblems(undefined, { timezone: "UTC" }, box.env).join()).toEqual("");
      // The undo always works, and after it the identity no longer clashes.
      const off = writeIdentitySettings("legacy", { proxy: null }, box.env);
      expect(off.proxy).toBeUndefined();
      expect(networkEngineClash("webkit", off)).toBeUndefined();
    } finally {
      box.cleanup();
    }
  });

  it("always lets set --shape off undo a shape on the engine that refuses it", () => {
    const box = sandbox();
    try {
      box.write(".local/share/turno/browser/shapes/bench.json", JSON.stringify({ name: "bench" }));
      // A Camoufox identity carrying a shape, as an older build or a hand edit could leave it, at
      // format 21, the first with the shape key.
      mkdirSync(join(box.home, ".local/share/turno/browser/identities/undo"), { recursive: true });
      box.write(
        ".local/share/turno/browser/identities/undo.json",
        JSON.stringify({
          version: 21,
          engine: "camoufox",
          shape: { profile: "bench.json" },
          created: "2026-12-01T00:00:00.000Z",
          updated: "2026-12-01T00:00:00.000Z",
        }),
      );
      // Every other edit is refused, because the identity is one that cannot launch...
      expect(() => writeIdentitySettings("undo", { timezone: "America/Monterrey" }, box.env)).toThrow(
        /does not go with engine "camoufox"/,
      );
      // ...and removing the shape, the one thing that fixes it, is not.
      expect(writeIdentitySettings("undo", { shape: null }, box.env).shape).toBeUndefined();
      expect(() => writeIdentitySettings("undo", { timezone: "UTC" }, box.env)).not.toThrow();
    } finally {
      box.cleanup();
    }
  });
});

describe("do takes the next exit, on Chrome and on Camoufox", () => {
  it("counts both `do` client names as a new start", () => {
    // The names `do` and its background server report (cli/do-background.ts, turno browser do).
    expect(launchKindOf("turno-browser-do")).toBe("relay");
    expect(launchKindOf("turno-browser-connect")).toBe("relay");
    expect(launchKindOf("claude-code")).toBe("server");
  });

  it("two `do` server starts on a round-robin identity take two different exits", () => {
    const box = sandbox();
    try {
      writeExit("office", { server: "http://192.0.2.10:8080" }, box.env);
      writeExit("peer", { server: "http://192.0.2.11:8080" }, box.env);
      const egress = { rotation: "round-robin" as const, rows: ["office", "peer"] };
      const catalog = readExits(box.env);
      // The launch kind both engines pass for `do`: `launchKindOf` of the name it reports.
      const kind = launchKindOf("turno-browser-do");
      expect(kind).toBe("relay");
      // One background server serves several `do` calls and keeps its exit: that is a server
      // launch (no advance), so only a new start moves the rotation. Two starts, two exits.
      const callsOnTheFirstServer = chooseExit("do", egress, catalog, box.env, 1, kind !== "server").row;
      const moreCalls = chooseExit("do", egress, catalog, box.env, 2, false).row;
      const secondStart = chooseExit("do", egress, catalog, box.env, 3, kind !== "server").row;
      expect([callsOnTheFirstServer, moreCalls, secondStart]).toEqual(["office", "office", "peer"]);
    } finally {
      box.cleanup();
    }
  });
});
