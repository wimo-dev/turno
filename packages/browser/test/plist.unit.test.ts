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
    ])
      expect(xml(body), body).toBeUndefined();
    expect(entries(xml("<plist><dict/></plist>"))).toEqual({});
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
