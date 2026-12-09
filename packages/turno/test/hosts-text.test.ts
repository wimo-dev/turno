import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { quoteSh, shLine } from "../src/core/shquote.js";
import { authNotice, firstAuthUrl, scrubRemote } from "../src/core/scrub.js";

/** What /bin/sh prints for `printf %s <script>`: the shell's own reading of the quoting. */
const shPrint = (script: string): string => execFileSync("/bin/sh", ["-c", `printf %s ${script}`]).toString();

describe("quoteSh and shLine", () => {
  it.each(["a b", "it's", "$HOME", "a\nb", "ñandú 日本", "", "--", "*"])("round-trips %j through /bin/sh", (word) => {
    expect(shPrint(quoteSh(word))).toBe(word);
  });

  it("quotes every word of an argv so the shell reads it back as the same words", () => {
    const out = execFileSync("/bin/sh", ["-c", shLine(["printf", "%s|%s", "a b", "it's"])]);
    expect(out.toString()).toBe("a b|it's");
  });
});

describe("scrubRemote", () => {
  it.each([
    [
      "a sign-in check link under its notice",
      "# To authenticate, visit:\n#   https://login.example.com/a/abc123",
      "auth-link",
    ],
    ["a callback URL with a code", "open https://example.com/cb?code=XYZ&state=1", "auth-link"],
    ["the notice that announces the link", "SSH requires an additional check.", "auth-link"],
    ["a pairing URL", "https://x.example/pair/AbC", "pairing"],
    ["a pairing code", "pairing code: 4F7Q-9KZ2", "pairing"],
  ])("drops the whole line for %s", (_what, input, kind) => {
    const out = scrubRemote(input);
    expect(out.dropped).toEqual([kind]);
    expect(out.text).toBe("");
  });

  it("removes the secret line and nothing around it", () => {
    const out = scrubRemote("before\nhttps://login.example.com/a/abc123\nafter\n");
    expect(out).toEqual({ text: "before\nafter\n", dropped: ["auth-link"] });
  });

  it.each([
    "https://login.example.com/",
    "https://login.example.com/a/b",
    "https://www.example.com/a/abc123",
    "error: no such file /home/me/app",
    "https://github.com/wimo-dev/turno",
    "Usage:\n  turno host list",
    "https://github.com/wimo-dev/turno\nKeys loaded: 3",
    "https://github.com/wimo-dev/turno\nToken expires in 5m",
    "https://github.com/wimo-dev/turno\nCode of conduct applies",
    "https://github.com/wimo-dev/turno\nSigned off by me",
    "Docs: https://example.com/docs\nAuthentication is required",
    "Dashboard: https://example.com/dash\nState: running",
    "Dashboard: https://example.com/\nState: running",
  ])("keeps %j untouched", (input) => {
    expect(scrubRemote(input)).toEqual({ text: input, dropped: [] });
  });

  describe("drops every line that carries a secret", () => {
    const dropsAll = (input: string, kind: string) => {
      expect(scrubRemote(input)).toEqual({ text: "", dropped: [kind] });
    };

    it.each([
      ["a value on the next line", "https://example.com/cb?code=\nXYZ123", "auth-link"],
      ["a path continued on the next line", "https://login.example.com/a/\nabc123SECRET", "auth-link"],
      ["a host wrapped across two lines", "https://login.example\n.com/a/abc123SECRET", "auth-link"],
      ["a check-link id cut after its path", "https://login.example.com/a\n/abc123SECRET", "auth-link"],
      ["a pairing code under its label", "Pairing code:\n  4F7Q-9KZ2", "pairing"],
      ["a code after a blank line", "Scan the QR or enter this code on your phone:\n\n  4F7Q-9KZ2", "pairing"],
      ["a host continued after indentation", "https://login.example\n   .com/a/abc123SECRET", "auth-link"],
      ["a host continued after a comment marker", "# https://login.example\n# .com/a/abc123SECRET", "auth-link"],
      ["a keyword split across the break", "https://x.example/pa\nir/AbC", "pairing"],
      ["an encoded keyword split across the break", "https://x.example/cb?%63o\nde=XYZ", "auth-link"],
      ["a non-web keyword split across the break", "orca://pa\nir/AbC", "pairing"],
    ])("a secret that continues on the next line: %s", (_what, input, kind) => dropsAll(input, kind));

    it.each([
      ["a code parameter", "https://x.example/cb?\ncode=XYZ", "auth-link"],
      ["a token after another parameter's separator", "https://x.example/cb?a=1&\ntoken=XYZ", "auth-link"],
      ["a state in the fragment", "https://x.example/cb#\nstate=XYZ", "auth-link"],
      ["a longer parameter name", "https://x.example/cb?\naccess_token=XYZ", "auth-link"],
      ["a label with a colon", "https://x.example/cb?\ncode: XYZ", "auth-link"],
      ["a secret after an ordinary parameter", "https://x.example/cb?\nfoo=1&code=XYZ", "auth-link"],
      ["a pairing path segment", "https://x.example/\npair/AbC", "pairing"],
      ["an encoded parameter name", "https://x.example/cb?\n%63ode=XYZ", "auth-link"],
      ["a signature", "https://x.example/cb?\nid=7&sig=abc", "auth-link"],
    ])("a URL cut right before the secret: %s", (_what, input, kind) => dropsAll(input, kind));

    it.each([
      ["orca", "orca://pair/AbC123", "pairing"],
      ["orca with a query", "orca://pair?code=XYZ", "pairing"],
      ["orca with a fragment", "orca://pair#AbC123", "pairing"],
      ["a socket", "wss://x.example/pair/AbC", "pairing"],
    ])("a URL of any scheme: %s", (_what, input, kind) => dropsAll(input, kind));

    it.each([
      ["a code in the fragment", "https://x.example/cb#code=XYZ", "auth-link"],
      ["a token in the fragment", "https://x.example/cb#token=XYZ", "auth-link"],
    ])("a secret in the URL fragment: %s", (_what, input, kind) => dropsAll(input, kind));

    it.each([
      ["a pairing_code field", "pairing_code: 4F7Q-9KZ2"],
      ["a spaced label", "pairing  code: 4F7Q-9KZ2"],
      ["a pair token", "pair token = 4F7Q-9KZ2"],
      ["a JSON pairing_code", '{"pairing_code":"4F7Q-9KZ2"}'],
      ["a JSON code", '{"code":"4F7Q-9KZ2","url":"x"}'],
      ["a JSON secret", '{"ok":true,"secret":"s3"}'],
    ])("pairing text and JSON secrets: %s", (_what, input) => dropsAll(input, "pairing"));

    it.each([
      ["a bracket", "https://x.example/a)b?code=XYZ", "auth-link"],
      ["an apostrophe", "https://x.example/it's/pair/AbC", "pairing"],
      ["an angle bracket", "<https://x.example/a>b?code=XYZ>", "auth-link"],
    ])("a URL is read to the next space: %s", (_what, input, kind) => dropsAll(input, kind));

    it.each([
      ["an encoded key name", "https://x.example/cb?%63ode=XYZ", "auth-link"],
      ["a doubly encoded key name", "https://x.example/cb?%2563ode=XYZ", "auth-link"],
      ["an encoded separator", "https://x.example/pair%2FAbC", "pairing"],
      ["a nested URL", "https://x.example/go?u=https%3A%2F%2Fy.example%2Fcb%3Fcode%3DXYZ", "auth-link"],
      ["an encoded key with a stray percent", "https://x.example/cb?%63ode=XYZ&p=100%", "auth-link"],
      ["an encoded check-link host", "https://login%2Eexample%2Ecom/a/abc123", "auth-link"],
      ["an encoded check-link path", "https://login.example.com%2Fa%2Fabc123", "auth-link"],
      [
        "a check link nested in another",
        "https://x.example/go?u=https%3A%2F%2Flogin.example.com%2Fa%2Fabc123",
        "auth-link",
      ],
    ])("an encoded URL: %s", (_what, input, kind) => dropsAll(input, kind));

    it.each([
      ["a bare check link", "https://login.example.com/a/abc123"],
      ["a check link with a port", "visit https://login.example.net:8443/a/Q7ZK2M9"],
    ])("a link in the shape of a sign-in check link, with no keyword: %s", (_what, input) =>
      dropsAll(input, "auth-link"),
    );

    it.each([
      ["#", "# To authenticate, visit:\n#\n#   https://example.net/s/Q7ZK2M"],
      ["//", "// To authenticate, visit:\n//\n//   https://example.net/s/Q7ZK2M"],
      [";", "; To authenticate, visit:\n; ;\n;   https://example.net/s/Q7ZK2M"],
    ])("the link after a notice and a line of only %j markers", (_what, input) => {
      const out = scrubRemote(input);
      expect(out.dropped).toEqual(["auth-link"]);
      expect(out.text).not.toContain("example.net");
    });

    it.each([
      ["authToken", "https://x.example/cb?authToken=XYZ"],
      ["apiKey", "https://x.example/cb?apiKey=XYZ"],
      ["an authorize path", "https://accounts.example/authorize?client_id=abc"],
      ["an oauth path", "https://accounts.example/oauth/start/AbC123"],
      ["a devicelogin path", "go to https://microsoft.example/devicelogin and enter ABCD1234"],
      ["a signature", "https://x.example/file?X-Amz-Signature=abc"],
    ])("a keyword inside a longer word: %s", (_what, input) => dropsAll(input, "auth-link"));

    it.each([
      ["a colored keyword", "https://x.example/cb?\x1b[1mcode\x1b[0m=XYZ", "auth-link"],
      ["a colored URL", "\x1b[36mhttps://x.example/pair/AbC\x1b[0m", "pairing"],
      ["a split host", "https://login.\x1b[0mexample.com/a/abc123", "auth-link"],
      ["a carriage-return redraw", "https://x.example/pair/AbC\rstatus ok", "pairing"],
    ])("terminal escapes do not hide it: %s", (_what, input, kind) => dropsAll(input, kind));
  });

  it("strips terminal escapes and control characters from the lines it keeps", () => {
    const raw =
      "\x1b[31merror\x1b[0m: boom\r\n\x1b]0;title\x07done\x00\x1b]8;;https://x.example/pair/AbC\x1b\\link\x1b]8;;\x1b\\\ttab";
    expect(scrubRemote(raw)).toEqual({ text: "error: boom\ndonelink\ttab", dropped: [] });
  });

  describe("stays linear on a long keyword-bearing word after an open URL", () => {
    const open = "https://x.example/cb?\n";
    it.each([
      ["a run of code with no ender", `${open}${"code".repeat(50000)}`, []],
      ["a run of aKey with no ender", `${open}${"aKey".repeat(50000)}`, []],
      ["a run of separated code names", `${open}${"&code".repeat(40000)}`, []],
      ["a run of code ending in =", `${open}${"code".repeat(50000)}=XYZ`, ["auth-link"]],
      ["a run of aKey ending in :", `${open}${"aKey".repeat(50000)}: XYZ`, ["auth-link"]],
    ])("%s", (_what, input, dropped) => {
      const start = performance.now();
      const out = scrubRemote(input);
      const elapsed = performance.now() - start;
      expect(out).toEqual({ text: dropped.length === 0 ? input : "", dropped });
      expect(elapsed).toBeLessThan(500);
    });
  });
});

describe("firstAuthUrl", () => {
  it.each([
    ["alone on a line", "https://login.example.com/a/abc123", "https://login.example.com/a/abc123"],
    [
      "under its notice",
      "# To authenticate, visit:\n#   https://login.example.com/a/abc123.",
      "https://login.example.com/a/abc123",
    ],
  ])("finds a check link %s, for --open", (_what, input, url) => {
    expect(firstAuthUrl(input)).toBe(url);
  });
});

describe("authNotice", () => {
  it("names the host and never carries a link", () => {
    expect(authNotice("devbox")).toBe("devbox asks to authorize the connection in a browser");
  });
});
