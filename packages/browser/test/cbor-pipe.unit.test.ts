import { constants } from "node:buffer";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { encodeCdpCbor } from "../src/cdp-cbor.js";
import {
  browserBuild,
  CBOR_PIPE,
  CBOR_PIPE_MIN_MAJOR,
  cborPipeChoice,
  installCborPipeRuntime,
  loadCborPipeCodec,
  versionOutput,
} from "../src/driver-patches/cbor-pipe.js";
import { applyDriverPatches } from "../src/driver-patches/format.js";
import { driverFilePaths } from "../src/driver-patches/hook.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const temp = () => (dir = mkdtempSync(join(tmpdir(), "turno-cbor-pipe-")));

describe("the CBOR pipe's choice of argument", () => {
  const build = (name: string, major: number) => () => ({ name, major });

  it("takes CBOR for Chrome, Chrome for Testing and Chromium from the first checked major", async () => {
    for (const name of ["Google Chrome", "Google Chrome for Testing", "Chromium"])
      expect(await cborPipeChoice("/x/chrome", build(name, CBOR_PIPE_MIN_MAJOR))).toEqual({
        argument: "--remote-debugging-pipe=cbor",
      });
  });

  it("keeps JSON, saying why, for any other case", async () => {
    const json = (executable: string | undefined, b: Parameters<typeof cborPipeChoice>[1]) =>
      cborPipeChoice(executable, b);
    expect(await json(undefined, build("Google Chrome", 200))).toEqual({
      argument: "--remote-debugging-pipe",
      why: "the browser's executable is not known before launch",
    });
    expect((await json("/x", () => undefined)).why).toBe("the browser's name and version could not be read");
    expect(
      (
        await json("/x", () => {
          throw new Error("ENOENT");
        })
      ).why,
    ).toBe("the browser's name and version could not be read");
    expect((await json("/x", build("Microsoft Edge", 200))).why).toBe("Microsoft Edge is not Chrome or Chromium");
    expect((await json("/x", build("Brave Browser", 200))).why).toBe("Brave Browser is not Chrome or Chromium");
    expect((await json("/x", build("Google Chrome", CBOR_PIPE_MIN_MAJOR - 1))).why).toBe(
      `Google Chrome ${CBOR_PIPE_MIN_MAJOR - 1} is older than ${CBOR_PIPE_MIN_MAJOR}, the first release it was checked with`,
    );
  });
});

describe("reading the browser's name and version", () => {
  it("from --version on Linux", async () => {
    const d = temp();
    const exe = join(d, "chrome");
    writeFileSync(exe, '#!/bin/sh\necho "Google Chrome 159.0.8154.112 "\n');
    chmodSync(exe, 0o755);
    expect(await browserBuild(exe, "linux")).toEqual({ name: "Google Chrome", major: 159 });
    writeFileSync(exe, '#!/bin/sh\necho "Chromium 141.0.7390.37 snap"\n');
    expect(await browserBuild(exe, "linux")).toEqual({ name: "Chromium", major: 141 });
    writeFileSync(exe, "#!/bin/sh\necho nothing\n");
    expect(await browserBuild(exe, "linux")).toBeUndefined();
  });

  it("from Info.plist on macOS, naming the app by its bundle identifier", async () => {
    const app = async (folder: string, plist: string) => {
      const d = temp();
      const exe = join(d, `${folder}.app`, "Contents", "MacOS", folder);
      mkdirSync(join(exe, ".."), { recursive: true });
      writeFileSync(join(d, `${folder}.app`, "Contents", "Info.plist"), `<plist><dict>${plist}</dict></plist>`);
      return browserBuild(exe, "darwin");
    };
    const version = "<key>CFBundleShortVersionString</key>\n<string>159.0.8154.112</string>";
    // Google Chrome's own Info.plist names it "Chrome".
    expect(
      await app(
        "Google Chrome",
        `<key>CFBundleIdentifier</key><string>com.google.Chrome</string><key>CFBundleName</key><string>Chrome</string>${version}`,
      ),
    ).toEqual({ name: "Google Chrome", major: 159 });
    expect(
      await app(
        "Google Chrome for Testing",
        `<key>CFBundleIdentifier</key><string>com.google.chrome.for.testing</string><key>CFBundleName</key><string>Chrome for Testing</string>${version}`,
      ),
    ).toEqual({ name: "Google Chrome for Testing", major: 159 });
    expect(
      await app(
        "Chromium",
        `<key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>CFBundleName</key><string>Chromium Browser</string>${version}`,
      ),
    ).toEqual({ name: "Chromium", major: 159 });
    expect(
      await app(
        "Google Chrome Canary",
        `<key>CFBundleIdentifier</key><string>com.google.Chrome.canary</string><key>CFBundleName</key><string>Chrome Canary</string>${version}`,
      ),
    ).toEqual({ name: "Google Chrome", major: 159 });
    // Another app keeps its own name with its identifier, even when that name is an accepted one.
    expect(
      await app(
        "Brave Browser",
        `<key>CFBundleIdentifier</key><string>com.brave.Browser</string><key>CFBundleName</key><string>Brave Browser</string>${version}`,
      ),
    ).toEqual({ name: "Brave Browser (com.brave.Browser)", major: 159 });
    expect(
      await app(
        "Other",
        `<key>CFBundleIdentifier</key><string>com.example.other</string><key>CFBundleName</key><string>Chromium</string>${version}`,
      ),
    ).toEqual({ name: "Chromium (com.example.other)", major: 159 });
    // A key in a comment is not read.
    expect(
      await app(
        "Other",
        `<!-- <key>CFBundleIdentifier</key><string>com.google.Chrome</string> --><key>CFBundleIdentifier</key><string>com.example.other</string><key>CFBundleName</key><string>Other</string>${version}`,
      ),
    ).toEqual({ name: "Other (com.example.other)", major: 159 });
    // Without an identifier, CFBundleName names the app, as before.
    expect(await app("Chromium", `<key>CFBundleName</key><string>Chromium</string>${version}`)).toEqual({
      name: "Chromium",
      major: 159,
    });
  });

  const macApp = async (contents: string | URL) => {
    const d = temp();
    const exe = join(d, "App.app", "Contents", "MacOS", "App");
    mkdirSync(join(exe, ".."), { recursive: true });
    const plist = join(d, "App.app", "Contents", "Info.plist");
    if (contents instanceof URL) copyFileSync(contents, plist);
    else
      writeFileSync(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${contents}<key>CFBundleShortVersionString</key><string>159.0.8154.112</string></dict></plist>`,
      );
    return browserBuild(exe, "darwin");
  };
  const sample = (name: string) => new URL(`fixtures/info-plist/${name}`, import.meta.url);

  it.each([
    ["chrome.plist", "Google Chrome", 159],
    ["chrome-for-testing.plist", "Google Chrome for Testing", 159],
    ["chromium.plist", "Chromium", 162],
  ])("reads an excerpt of a real Info.plist: %s", async (file, name, major) => {
    expect(await macApp(sample(file))).toEqual({ name, major });
  });

  it("reads a binary Info.plist", async () => {
    expect(await macApp(sample("chrome-binary.plist"))).toEqual({ name: "Google Chrome", major: 159 });
  });

  const chrome = "<key>CFBundleIdentifier</key><string>com.google.Chrome</string>";
  const other =
    "<key>CFBundleIdentifier</key><string>com.example.other</string><key>CFBundleName</key><string>Other</string>";
  const asChromium = (id: string) =>
    `<key>CFBundleIdentifier</key>${id}<key>CFBundleName</key><string>Chromium</string>` as const;
  it.each([
    [
      "the key inside a CDATA section of another string",
      `<key>Note</key><string><![CDATA[${chrome}]]></string>${other}`,
      "Other (com.example.other)",
    ],
    [
      "the key in a nested dictionary before the root one",
      `<key>Nested</key><dict>${chrome}</dict>${other}`,
      "Other (com.example.other)",
    ],
    [
      "the key only in a nested dictionary",
      `<key>Nested</key><dict>${chrome}</dict><key>CFBundleName</key><string>Other</string>`,
      "Other",
    ],
    [
      "a CDATA identifier",
      asChromium("<string><![CDATA[com.example.other]]></string>"),
      "Chromium (com.example.other)",
    ],
    [
      "a split CDATA identifier",
      asChromium("<string><![CDATA[com.example.]]><![CDATA[other]]></string>"),
      "Chromium (com.example.other)",
    ],
    ["whitespace inside the tag", asChromium("<string >com.example.other</string>"), "Chromium (com.example.other)"],
    [
      "whitespace inside the end tag",
      asChromium("<string>com.example.other</string >"),
      "Chromium (com.example.other)",
    ],
    ["a line break inside the tag", asChromium("<string\n>com.example.other</string>"), "Chromium (com.example.other)"],
    [
      "Chrome's identifier as CDATA, with whitespace in the key's tags",
      "<key >CFBundleIdentifier</key ><string><![CDATA[com.google.Chrome]]></string>",
      "Google Chrome",
    ],
    ["an identifier that is not a string", asChromium("<array/>"), undefined],
    ["an empty identifier", asChromium("<string></string>"), undefined],
    [
      "an identifier with XML whitespace around it",
      "<key>CFBundleIdentifier</key><string>\n\tcom.google.Chrome </string>",
      "Google Chrome",
    ],
    [
      "an identifier that ends in a no-break space",
      "<key>CFBundleIdentifier</key><string>com.google.Chrome\u00a0</string><key>CFBundleName</key><string>Chrome</string>",
      "Chrome (com.google.Chrome\u00a0)",
    ],
    [
      "a plist that is not well-formed",
      "<key>CFBundleName</key><string>Chromium</string><key>Broken</key><string>a & b</string>",
      undefined,
    ],
  ])("names a macOS app by its root dictionary's keys: %s", async (_form, plist, name) => {
    expect(await macApp(plist)).toEqual(name === undefined ? undefined : { name, major: 159 });
  });

  it("does not read an Info.plist that is not a regular file of a plist's size", async () => {
    const d = temp();
    const exe = join(d, "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
    mkdirSync(join(d, "Google Chrome.app", "Contents", "Info.plist"), { recursive: true });
    expect(await browserBuild(exe, "darwin")).toBeUndefined();
  });

  it("gives up on --version at its deadline, even for a child that ignores SIGTERM", async () => {
    const d = temp();
    const exe = join(d, "chrome");
    writeFileSync(exe, `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`);
    chmodSync(exe, 0o755);
    const started = Date.now();
    expect(await versionOutput(exe, 300)).toBeUndefined();
    expect(await browserBuild(exe, "linux", 300)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("reads --version from a wrapper that leaves a process holding its output", async () => {
    const d = temp();
    const exe = join(d, "chrome");
    writeFileSync(exe, '#!/bin/sh\necho "Chromium 160.0.7000.1"\nsleep 3 &\n');
    chmodSync(exe, 0o755);
    const started = Date.now();
    expect(await browserBuild(exe, "linux", 2000)).toEqual({ name: "Chromium", major: 160 });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("from the version folder on Windows, named by the install's folders", async () => {
    const d = temp();
    const app = join(d, "Google", "Chrome", "Application");
    mkdirSync(join(app, "158.0.1.2"), { recursive: true });
    mkdirSync(join(app, "159.0.8154.112"));
    expect(await browserBuild(join(app, "chrome.exe"), "win32")).toEqual({ name: "Google Chrome", major: 159 });
    mkdirSync(join(d, "Microsoft", "Edge", "Application", "159.0.1.1"), { recursive: true });
    expect(await browserBuild(join(d, "Microsoft", "Edge", "Application", "msedge.exe"), "win32")).toBeUndefined();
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

  it("gives the driver a runtime that writes one line for JSON with the setting on, and for a rejected pipe", async () => {
    const lines: string[] = [];
    installCborPipeRuntime((line) => lines.push(line));
    const runtime = (globalThis as Record<symbol, unknown>)[Symbol.for("turno-browser.cbor-pipe")] as {
      argument(e: string | undefined): Promise<string>;
      maxSize: number;
      encode(m: object): Buffer;
      decode(b: Buffer): unknown;
      size(b: Buffer): number | undefined;
      rejected(what: string): void;
    };
    try {
      expect(await runtime.argument(undefined)).toBe("--remote-debugging-pipe");
      expect(runtime.maxSize).toBe(constants.MAX_STRING_LENGTH);
      runtime.rejected("answered in something else than CBOR");
      expect(lines).toEqual([
        "turno-browser: the CBOR pipe is on (--cbor-pipe on), but the browser's executable is not known before launch, so this browser runs over JSON\n",
        "turno-browser: the browser answered in something else than CBOR over the CBOR pipe, so the connection to the browser ends; turn it off with --cbor-pipe off\n",
      ]);
      await loadCborPipeCodec();
      const message = { id: 1, method: "Browser.getVersion", params: {} };
      const bytes = runtime.encode(message);
      expect(runtime.size(bytes)).toBe(bytes.length);
      expect(runtime.decode(bytes)).toEqual(message);
      expect(() => runtime.size(Buffer.from('{"id":1}\0'))).toThrow();
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("turno-browser.cbor-pipe")];
    }
  });

  describe("the patched pipe reader", () => {
    // The driver's PipeTransport as the patch edits it, run on in-memory pipes.
    const transport = () => {
      const source = applyDriverPatches(readFileSync(driverFilePaths().real, "utf8"), [CBOR_PIPE]).source;
      const start = source.indexOf("PipeTransport2 = class {");
      const end = source.indexOf("\n    };\n", start);
      const PipeTransport = new Function(
        "debugLogger",
        `return ${source.slice(start + "PipeTransport2 = ".length, end + 6)}`,
      )({ log() {} });
      const write = new PassThrough();
      const read = new PassThrough();
      const pipe = new PipeTransport(write, read, true) as {
        onmessage?: (m: unknown) => void;
        _pendingBuffers: Buffer[];
      };
      return { pipe, write, read };
    };
    const withRuntime = async (body: (lines: string[]) => Promise<void>) => {
      const lines: string[] = [];
      installCborPipeRuntime((line) => lines.push(line));
      await loadCborPipeCodec();
      try {
        await body(lines);
      } finally {
        delete (globalThis as Record<symbol, unknown>)[Symbol.for("turno-browser.cbor-pipe")];
      }
    };
    const tick = () => new Promise((r) => setImmediate(r));

    it("reads a message that arrives in pieces", () =>
      withRuntime(async (lines) => {
        const { pipe, read } = transport();
        const got: unknown[] = [];
        pipe.onmessage = (m) => got.push(m);
        const bytes = encodeCdpCbor({ id: 1, result: { a: "b" } });
        for (const piece of [bytes.subarray(0, 2), bytes.subarray(2, 9), bytes.subarray(9)]) {
          read.write(piece);
          await tick();
        }
        await tick();
        expect(got).toEqual([{ id: 1, result: { a: "b" } }]);
        expect(lines).toEqual([]);
      }));

    it("ends the pipe at the header of a message larger than it reads, keeping none of it", () =>
      withRuntime(async (lines) => {
        const { pipe, read, write } = transport();
        read.write(Buffer.from([0xd8, 0x18, 0x5a, 0xff, 0xff, 0xff, 0xff]));
        await tick();
        expect(lines).toEqual([
          "turno-browser: the browser sent a message larger than turno-browser reads over the CBOR pipe, so the connection to the browser ends; turn it off with --cbor-pipe off\n",
        ]);
        expect(pipe._pendingBuffers).toEqual([]);
        expect(read.destroyed && write.destroyed).toBe(true);
      }));

    it("takes a message up to its limit", () =>
      withRuntime(async (lines) => {
        const runtime = (globalThis as Record<symbol, unknown>)[Symbol.for("turno-browser.cbor-pipe")] as {
          maxSize: number;
        };
        const bytes = encodeCdpCbor({ id: 2, result: { s: "x".repeat(100) } });
        runtime.maxSize = bytes.length;
        const { pipe, read } = transport();
        const got: unknown[] = [];
        pipe.onmessage = (m) => got.push(m);
        read.write(bytes);
        await tick();
        await tick();
        expect(got).toHaveLength(1);
        runtime.maxSize = bytes.length - 1;
        read.write(bytes);
        await tick();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("larger than turno-browser reads");
      }));
  });
});
