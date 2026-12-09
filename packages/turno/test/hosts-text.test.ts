import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { quoteSh, shLine } from "../src/core/shquote.js";
import { authNotice, scrubRemote } from "../src/core/scrub.js";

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
    ["a Tailscale check link", "# To authenticate, visit:\n#   https://login.tailscale.com/a/abc123", "auth-link"],
    ["a callback URL with a code", "open https://example.com/cb?code=XYZ&state=1", "auth-link"],
    ["the notice that announces the link", "Tailscale SSH requires an additional check.", "auth-link"],
    ["a pairing URL", "https://x.example/pair/AbC", "pairing"],
    ["a pairing code", "pairing code: 4F7Q-9KZ2", "pairing"],
  ])("drops the whole line for %s", (_what, input, kind) => {
    const out = scrubRemote(input);
    expect(out.dropped).toEqual([kind]);
    expect(out.text).toBe("");
  });

  it("removes the secret line and nothing around it", () => {
    const out = scrubRemote("before\nhttps://login.tailscale.com/a/abc123\nafter\n");
    expect(out).toEqual({ text: "before\nafter\n", dropped: ["auth-link"] });
  });

  it.each(["error: no such file /home/me/app", "https://github.com/wimo-dev/turno"])("keeps %j untouched", (input) => {
    expect(scrubRemote(input)).toEqual({ text: input, dropped: [] });
  });
});

describe("authNotice", () => {
  it("names the host and never carries a link", () => {
    expect(authNotice("devbox")).toBe("devbox asks to authorize the connection in a browser");
  });
});
