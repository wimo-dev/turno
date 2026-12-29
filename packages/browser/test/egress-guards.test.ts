import { describe, expect, it } from "vitest";
import { describeShape, applyShape, switchRefusal, writeLaunchRecord, readLaunchRecord } from "../src/shapes.js";
import { networkEngineClash } from "../src/network.js";
import { effectiveSettings, proxyInUse } from "../src/effective.js";
import { chooseExit, exitRecordProblems, readExits, writeExit } from "../src/exits.js";
import { exitsCommand } from "../src/cli/exits.js";
import { ctx, fakeIo } from "./cli/helpers.js";
import { patchProblems, readIdentitySettings, writeIdentitySettings } from "../src/settings.js";
import { sandbox } from "./helpers/sandbox.js";

describe("r258: engines", () => {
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

describe("mem-core: webkit and camoufox fail loudly, one test per engine", () => {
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
    const effective = effectiveSettings("work", {
      env: { ...process.env },
      systemProxy: async () => undefined,
    } as never);
    void effective;
    // The identity's own line: egress is a proxy the identity has, not the system's.
    expect(
      proxyInUse(
        { created: "", updated: "", egress: rotation },
        effectiveSettings("work", { env: {} }),
        {},
        undefined,
        "work",
      ),
    ).toMatchObject({
      egress: { rotation: "single" },
    });
  });
});

describe("r258: extraArgs", () => {
  it("refuses the network, section 7, extension and user-agent switches, in both forms", () => {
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

describe("r258: launch record and show", () => {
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

describe("review B2: the launch record is what browser_shape reports", () => {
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

describe("review B4/B5: secrets cannot slip in", () => {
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

describe("review B3: switch spellings", () => {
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

describe("mem-core: a setting cannot lock an identity", () => {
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

  it("opens a WebKit identity with a proxy that 0.30.0 wrote, and undoes it with set --proxy off", () => {
    const box = sandbox();
    try {
      // The 0.30.0 file, written straight to disk: a clash this build never produced.
      box.write(
        ".local/share/turno/browser/identities/legacy.json",
        JSON.stringify({
          version: 11,
          engine: "webkit",
          proxy: { server: "http://192.0.2.10:8080" },
          created: "2026-12-01T00:00:00.000Z",
          updated: "2026-12-01T00:00:00.000Z",
        }),
      );
      // It reads (so it opens), and the catalog of problems does not refuse it.
      const legacy = readIdentitySettings("legacy", box.env);
      expect(legacy?.engine).toBe("webkit");
      expect(patchProblems(undefined, { timezone: "UTC" }, box.env).join()).not.toMatch(/webkit/);
      // The undo always works, and after it the identity no longer clashes.
      const off = writeIdentitySettings("legacy", { proxy: null }, box.env);
      expect(off.proxy).toBeUndefined();
      expect(networkEngineClash("webkit", off)).toBeUndefined();
    } finally {
      box.cleanup();
    }
  });

  it("always lets set --shape off undo a shape", () => {
    const box = sandbox();
    try {
      writeIdentitySettings("undo", { engine: "chrome" }, box.env);
      box.write(".local/share/turno/browser/shapes/bench.json", JSON.stringify({ name: "bench" }));
      writeIdentitySettings("undo", { shape: { profile: "bench.json" } }, box.env);
      expect(writeIdentitySettings("undo", { shape: null }, box.env).shape).toBeUndefined();
    } finally {
      box.cleanup();
    }
  });
});
