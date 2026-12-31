import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { plistRoot } from "../src/plist.js";

// Excerpts of real Info.plist files, with the real values of the keys the check reads (see the README there).
const fixture = (name: string) => readFileSync(new URL(`fixtures/info-plist/${name}`, import.meta.url));
const xml = (body: string) => plistRoot(Buffer.from(body));
const dict = (entries: string) => xml(`<plist version="1.0"><dict>${entries}</dict></plist>`);
const entries = (root: ReadonlyMap<string, string | null> | undefined) => (root ? Object.fromEntries(root) : root);

describe("an XML plist's root dictionary", () => {
  it("reads an excerpt of a real app's Info.plist, past its declaration, document type and nested values", () => {
    for (const [file, id, name, version] of [
      ["chrome.plist", "com.google.Chrome", "Chrome", "159.0.8154.113"],
      ["chrome-for-testing.plist", "com.google.chrome.for.testing", "Google Chrome for Testing", "159.0.8154.112"],
      ["chromium.plist", "org.chromium.Chromium", "Chromium", "162.0.8252.0"],
    ] as const) {
      const root = plistRoot(fixture(file));
      expect(root?.get("CFBundleIdentifier")).toBe(id);
      expect(root?.get("CFBundleName")).toBe(name);
      expect(root?.get("CFBundleShortVersionString")).toBe(version);
      // Its first key holds a dictionary, which is not a string.
      expect(root?.get("ASWebAuthenticationSessionWebBrowserSupportCapabilities")).toBeNull();
    }
  });

  it("reads only the root's own keys, never one inside a nested value or a CDATA section", () => {
    expect(
      entries(
        dict(
          "<key>A</key><dict><key>CFBundleIdentifier</key><string>nested</string></dict>" +
            "<key>B</key><array><dict><key>CFBundleIdentifier</key><string>deeper</string></dict><string>x</string></array>" +
            "<key>C</key><string><![CDATA[<key>CFBundleIdentifier</key><string>quoted</string>]]></string>",
        ),
      ),
    ).toEqual({ A: null, B: null, C: "<key>CFBundleIdentifier</key><string>quoted</string>" });
  });

  it("reads CDATA, split CDATA, entities, whitespace inside tags and empty elements", () => {
    expect(
      entries(
        dict(
          "<key>a</key><string><![CDATA[com.example.one]]></string>" +
            "<key>b</key><string>com.<![CDATA[example.]]><![CDATA[two]]></string>" +
            "<key>c</key><string>&lt;&amp;&gt;&quot;&apos;&#46;&#x2E;&#xF1;</string>" +
            "<key\n>d</key ><string\t>three</string\n><key>e</key><string/><key>f</key><string ></string><key>g</key><true/>" +
            "<!-- <key>h</key><string>commented</string> --><?pi x?>",
        ),
      ),
    ).toEqual({ a: "com.example.one", b: "com.example.two", c: "<&>\"'..\u00f1", d: "three", e: "", f: "", g: null });
  });

  it("keeps the last value of a key given twice", () => {
    expect(dict("<key>k</key><string>first</string><key>k</key><string>last</string>")?.get("k")).toBe("last");
  });

  it("takes a dictionary without the plist element, and UTF-16 text with a byte order mark", () => {
    expect(entries(xml("<dict><key>k</key><string>v</string></dict>"))).toEqual({ k: "v" });
    const body =
      '<?xml version="1.0" encoding="UTF-16"?><plist><dict><key>k</key><string>\u00f1</string></dict></plist>';
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, "utf16le")]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(body, "utf16le").swap16()]);
    expect(entries(plistRoot(le))).toEqual({ k: "\u00f1" });
    expect(entries(plistRoot(be))).toEqual({ k: "\u00f1" });
    expect(entries(plistRoot(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)])))).toEqual({
      k: "\u00f1",
    });
  });

  it("reads nothing from a document that is not a well-formed plist with a dictionary at its root", () => {
    for (const body of [
      "",
      "not xml",
      "<plist><array><string>x</string></array></plist>",
      "<plist><dict><key>k</key><string>v</string></dict>",
      "<plist><dict><key>k</key><string>v</dict></string></plist>",
      "<plist><dict><key>k</key></dict></plist>",
      "<plist><dict><string>k</string><string>v</string></dict></plist>",
      "<plist><dict>text<key>k</key><string>v</string></dict></plist>",
      "<plist><dict><key>k</key><string>a & b</string></dict></plist>",
      "<plist><dict><key>k</key><string>&nbsp;</string></dict></plist>",
      "<plist><dict><key>k</key><string>&#x110000;</string></dict></plist>",
      "<plist><dict><key>k</key><string><b/></string></dict></plist>",
      "<plist><dict/><dict/></plist>",
      "<plist><dict/></plist><dict/>",
      "<plist><dict><key>k</key><string><![CDATA[open</string></dict></plist>",
      "<plist><dict><!-- open </dict></plist>",
      // Whitespace that XML does not define as such.
      "<plist><dict>\u00a0<key>k</key><string>v</string></dict></plist>",
      "<plist><dict><key>k</key><string\u00a0>v</string></dict></plist>",
      // A declaration other than one document type before the root.
      "<!FOO><plist><dict/></plist>",
      "<plist><dict><!DOCTYPE plist><key>k</key><string>v</string></dict></plist>",
      "<!DOCTYPE plist><!DOCTYPE plist><plist><dict/></plist>",
      // A root value that is not a plist value element.
      "<plist><dict><key>k</key><bogus>v</bogus></dict></plist>",
      "<plist><dict><key>k</key><key>v</key></dict></plist>",
      // A character reference to something that is not an XML character.
      "<plist><dict><key>k</key><string>&#0;</string></dict></plist>",
      "<plist><dict><key>k</key><string>&#xD800;</string></dict></plist>",
      "<plist><dict><key>k</key><string>&#xFFFE;</string></dict></plist>",
    ])
      expect(xml(body), body).toBeUndefined();
    expect(entries(xml("<plist><dict/></plist>"))).toEqual({});
    expect(entries(xml('<!DOCTYPE plist [ <!ENTITY x "]>"> ]>\n<plist><dict/></plist>'))).toEqual({});
    // Text that is not UTF-8, or UTF-16 with a lone surrogate.
    expect(
      plistRoot(Buffer.from([...Buffer.from("<dict><key>k</key><string>"), 0xff, ...Buffer.from("</string></dict>")])),
    ).toBe(undefined);
    const lone = Buffer.from("<dict><key>k</key><string>\ud800</string></dict>", "utf16le");
    expect(plistRoot(Buffer.concat([Buffer.from([0xff, 0xfe]), lone]))).toBeUndefined();
  });

  it("reads a megabyte of bare ampersands in linear time", () => {
    // A global replace with a callback finds every match before the first callback: an entity
    // name that ran to the next ";" made that quadratic, minutes for a file under the size cap.
    const started = performance.now();
    expect(xml(`<plist><dict><key>k</key><string>${"&a".repeat(500_000)}</string></dict></plist>`)).toBeUndefined();
    expect(xml(`<plist><dict><key>k</key><string>${"a&amp;".repeat(200_000)}</string></dict></plist>`)?.get("k")).toBe(
      "a&".repeat(200_000),
    );
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("a binary plist's root dictionary", () => {
  it("reads the same entries as the XML it was converted from", () => {
    expect(entries(plistRoot(fixture("chrome-binary.plist")))).toEqual(entries(plistRoot(fixture("chrome.plist"))));
  });

  // Python's plistlib wrote these: a dictionary with an ASCII and a UTF-16 string, an integer and
  // a nested dictionary; and an array.
  const binary = (base64: string) => Buffer.from(base64, "base64");
  const SMALL = binary(
    "YnBsaXN0MDDVAQIDBAUGBwgJCl8QEkNGQnVuZGxlSWRlbnRpZmllclxDRkJ1bmRsZU5hbWVfEBpDRkJ1bmRsZVNob3J0VmVyc2lvblN0cmluZ18QD0NGQnVuZGxlVmVyc2lvblZOZXN0ZWRuAGMAbwBtAC4AZQB4AGEAbQBwAGwAZQAuAPEAb1hDaHJvbWl1bV4xNTkuMC44MTU0LjExMhAH0QELXxARY29tLmdvb2dsZS5DaHJvbWUIEyg1UmRriJGgoqUAAAAAAAABAQAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAuQ==",
  );

  it("reads ASCII and UTF-16 strings, and gives null for any other value", () => {
    expect(entries(plistRoot(SMALL))).toEqual({
      CFBundleIdentifier: "com.example.\u00f1o",
      CFBundleName: "Chromium",
      CFBundleShortVersionString: "159.0.8154.112",
      CFBundleVersion: null,
      Nested: null,
    });
  });

  /**
   * A binary plist from its objects, written in order: one byte per offset and per reference
   * unless told otherwise, the first object as the root.
   */
  const bplist = (objects: number[][], options: { offsets?: number[]; refSize?: number; count?: bigint } = {}) => {
    const body = [...Buffer.from("bplist00")];
    const offsets: number[] = [];
    for (const object of objects) {
      offsets.push(body.length);
      body.push(...object);
    }
    const trailer = Buffer.alloc(32);
    trailer[6] = 1;
    trailer[7] = options.refSize ?? 1;
    trailer.writeBigUInt64BE(options.count ?? BigInt(objects.length), 8);
    trailer.writeBigUInt64BE(BigInt(body.length), 24);
    return Buffer.concat([Buffer.from(body), Buffer.from(options.offsets ?? offsets), trailer]);
  };
  // { k: "ok" }: a dictionary of one entry, its key and its value.
  const OK = [
    [0xd1, 1, 2],
    [0x51, 0x6b],
    [0x52, 0x6f, 0x6b],
  ];

  it("reads a crafted one, and nothing from one whose objects or references are out of bounds", () => {
    expect(entries(plistRoot(bplist(OK)))).toEqual({ k: "ok" });
    // A string longer than what is left before the offset table.
    expect(plistRoot(bplist([OK[0] as number[], OK[1] as number[], [0x5f, 0x10, 0xff, 0x6f, 0x6b]]))).toBeUndefined();
    // A value whose offset points inside the header.
    expect(plistRoot(bplist(OK, { offsets: [8, 11, 0] }))).toBeUndefined();
    // An object count far past the offset table.
    expect(plistRoot(bplist(OK, { count: 2n ** 53n - 1n }))).toBeUndefined();
    // References of no bytes, in a dictionary that claims a large count.
    expect(
      plistRoot(
        bplist(
          [
            [0xdf, 0x13, 0, 0, 0, 0, 0x80, 0, 0, 0],
            [0x51, 0x6b],
          ],
          { refSize: 0 },
        ),
      ),
    ).toBeUndefined();
  });

  it("reads nothing from one whose root is not a dictionary, or that is cut short", () => {
    expect(plistRoot(binary("YnBsaXN0MDChAVFhCAoAAAAAAAABAQAAAAAAAAACAAAAAAAAAAAAAAAAAAAADA=="))).toBeUndefined();
    for (const size of [8, 40, SMALL.length - 1]) expect(plistRoot(SMALL.subarray(0, size)), `${size}`).toBeUndefined();
    const real = fixture("chrome-binary.plist");
    expect(plistRoot(real.subarray(0, real.length - 33))).toBeUndefined();
    // A root object whose offset points past the objects.
    const bad = Buffer.from(SMALL);
    bad[Number(bad.readBigUInt64BE(bad.length - 8))] = 0xff;
    expect(plistRoot(bad)).toBeUndefined();
  });
});
