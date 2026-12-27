import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyDriverPatches } from "../src/driver-patches/format.js";
import { readFileSync } from "node:fs";
import { driverFilePaths } from "../src/driver-patches/hook.js";
import {
  browserBuild,
  CBOR_PIPE,
  CBOR_PIPE_MIN_MAJOR,
  cborPipeChoice,
  installCborPipeRuntime,
} from "../src/driver-patches/cbor-pipe.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const temp = () => (dir = mkdtempSync(join(tmpdir(), "turno-cbor-pipe-")));

describe("the CBOR pipe's choice of argument", () => {
  const build = (name: string, major: number) => () => ({ name, major });

  it("takes CBOR for Chrome, Chrome for Testing and Chromium from the first checked major", () => {
    for (const name of ["Google Chrome", "Google Chrome for Testing", "Chromium"])
      expect(cborPipeChoice("/x/chrome", build(name, CBOR_PIPE_MIN_MAJOR))).toEqual({
        argument: "--remote-debugging-pipe=cbor",
      });
  });

  it("keeps JSON, saying why, for any other case", () => {
    const json = (executable: string | undefined, b: Parameters<typeof cborPipeChoice>[1]) =>
      cborPipeChoice(executable, b);
    expect(json(undefined, build("Google Chrome", 200))).toEqual({
      argument: "--remote-debugging-pipe",
      why: "the browser's executable is not known before launch",
    });
    expect(json("/x", () => undefined).why).toBe("the browser's name and version could not be read");
    expect(
      json("/x", () => {
        throw new Error("ENOENT");
      }).why,
    ).toBe("the browser's name and version could not be read");
    expect(json("/x", build("Microsoft Edge", 200)).why).toBe("Microsoft Edge is not Chrome or Chromium");
    expect(json("/x", build("Brave Browser", 200)).why).toBe("Brave Browser is not Chrome or Chromium");
    expect(json("/x", build("Google Chrome", CBOR_PIPE_MIN_MAJOR - 1)).why).toBe(
      `Google Chrome ${CBOR_PIPE_MIN_MAJOR - 1} is older than ${CBOR_PIPE_MIN_MAJOR}, the first release it was checked with`,
    );
  });
});

describe("reading the browser's name and version", () => {
  it("from --version on Linux", () => {
    const d = temp();
    const exe = join(d, "chrome");
    writeFileSync(exe, '#!/bin/sh\necho "Google Chrome 159.0.8154.112 "\n');
    chmodSync(exe, 0o755);
    expect(browserBuild(exe, "linux")).toEqual({ name: "Google Chrome", major: 159 });
    writeFileSync(exe, '#!/bin/sh\necho "Chromium 141.0.7390.37 snap"\n');
    expect(browserBuild(exe, "linux")).toEqual({ name: "Chromium", major: 141 });
    writeFileSync(exe, "#!/bin/sh\necho nothing\n");
    expect(browserBuild(exe, "linux")).toBeUndefined();
  });

  it("from Info.plist on macOS", () => {
    const d = temp();
    const exe = join(d, "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
    mkdirSync(join(exe, ".."), { recursive: true });
    writeFileSync(
      join(d, "Google Chrome.app", "Contents", "Info.plist"),
      "<plist><dict><key>CFBundleName</key>\n<string>Google Chrome</string><key>CFBundleShortVersionString</key><string>159.0.8154.112</string></dict></plist>",
    );
    expect(browserBuild(exe, "darwin")).toEqual({ name: "Google Chrome", major: 159 });
  });

  it("from the version folder on Windows, named by the install's folders", () => {
    const d = temp();
    const app = join(d, "Google", "Chrome", "Application");
    mkdirSync(join(app, "158.0.1.2"), { recursive: true });
    mkdirSync(join(app, "159.0.8154.112"));
    expect(browserBuild(join(app, "chrome.exe"), "win32")).toEqual({ name: "Google Chrome", major: 159 });
    mkdirSync(join(d, "Microsoft", "Edge", "Application", "159.0.1.1"), { recursive: true });
    expect(browserBuild(join(d, "Microsoft", "Edge", "Application", "msedge.exe"), "win32")).toBeUndefined();
  });
});

describe("the CBOR pipe patch", () => {
  it("applies whole to the pinned driver, and the edited file still parses", () => {
    const source = readFileSync(driverFilePaths().real, "utf8");
    const out = applyDriverPatches(source, [CBOR_PIPE]);
    expect(out.outcomes).toEqual([{ id: "cbor-pipe", applied: true }]);
    expect(() => new Function(out.source)).not.toThrow();
    expect(out.source.match(/\/\* turno: cbor-pipe \*\//g)).toHaveLength(CBOR_PIPE.edits.length);
  });

  it("applies none of its edits when one anchor is missing", () => {
    const source = readFileSync(driverFilePaths().real, "utf8");
    const broken = {
      ...CBOR_PIPE,
      edits: [
        ...CBOR_PIPE.edits,
        { anchor: "not in the driver file at all, anywhere", replacement: "/* turno: cbor-pipe */" },
      ],
    };
    const out = applyDriverPatches(source, [broken]);
    expect(out.outcomes).toEqual([{ id: "cbor-pipe", applied: false, why: "anchor" }]);
    expect(out.source).toBe(source);
  });

  it("gives the driver a runtime that writes one line for JSON with the setting on, and for a rejected pipe", () => {
    const lines: string[] = [];
    installCborPipeRuntime((line) => lines.push(line));
    const runtime = (globalThis as Record<symbol, unknown>)[Symbol.for("turno-browser.cbor-pipe")] as {
      argument(e: string | undefined): string;
      encode(m: object): Buffer;
      decode(b: Buffer): unknown;
      size(b: Buffer): number | undefined;
      rejected(what: string): void;
    };
    try {
      expect(runtime.argument(undefined)).toBe("--remote-debugging-pipe");
      runtime.rejected("answered in something else than CBOR");
      expect(lines).toEqual([
        "turno-browser: the CBOR pipe is on (--cbor-pipe on), but the browser's executable is not known before launch, so this browser runs over JSON\n",
        "turno-browser: the browser answered in something else than CBOR over the CBOR pipe, so the launch stops; turn it off with --cbor-pipe off\n",
      ]);
      const message = { id: 1, method: "Browser.getVersion", params: {} };
      const bytes = runtime.encode(message);
      expect(runtime.size(bytes)).toBe(bytes.length);
      expect(runtime.decode(bytes)).toEqual(message);
      expect(() => runtime.size(Buffer.from('{"id":1}\0'))).toThrow();
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("turno-browser.cbor-pipe")];
    }
  });
});
