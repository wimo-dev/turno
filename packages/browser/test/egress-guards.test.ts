import { describe, expect, it } from "vitest";
import { describeShape, applyShape, switchRefusal, writeLaunchRecord, readLaunchRecord } from "../src/shapes.js";
import { networkEngineClash } from "../src/network.js";
import { effectiveSettings, proxyInUse } from "../src/effective.js";
import { writeExit } from "../src/exits.js";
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

describe("r258: extraArgs", () => {
  it("refuses the network, section 7, extension and user-agent switches, in both forms", () => {
    for (const bad of [
      "--host-resolver-rules=MAP x 1.2.3.4",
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
    box.cleanup();
  });

  it("proxyInUse reports the rotation and the last exit, not the exit server", () => {
    const box = sandbox();
    writeExit("office", { server: "http://192.0.2.10:8080" }, box.env);
    const settings = { created: "", updated: "", egress: { rotation: "round-robin" as const, rows: ["office"] } };
    const eff = effectiveSettings("work", { env: box.env });
    // Before any launch the rotation still reports itself, with no exit used.
    const before = proxyInUse(settings, eff, box.env, undefined, "work");
    expect(before).toMatchObject({ egress: { rotation: "round-robin", rows: ["office"] } });
    expect(before).not.toHaveProperty("egress.lastUsed");
    expect(before).not.toHaveProperty("server");
    box.cleanup();
  });
});
