import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { recordingReason } from "../src/login-tool.js";
import type { ElementHandle, Locator, Page } from "patchright-core";
import { Redactor, VaultGuard, redactStream, variantsOf, wellFormed } from "../src/redact.js";
import { cookieMaskReason, secretStrings } from "../src/storage-mask.js";

describe("the vault redactor", () => {
  it("hides a value as typed and as pages and tools encode it", () => {
    const r = new Redactor();
    const value = 'p@ss w0rd&"x"';
    r.add(value, "github password");
    const body = new URLSearchParams({ user: "a", pass: value }).toString();
    const text = [
      `textbox "Password": ${value}`,
      `POST /session ${body}`,
      `{"password":${JSON.stringify(value)}}`,
      `<input value="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`,
      `GET /?p=${encodeURIComponent(value)}`,
    ].join("\n");
    const out = r.text(text);
    for (const v of variantsOf(value)) expect(out).not.toContain(v);
    expect(out.match(/\[vault: github password\]/g)?.length).toBe(5);
  });

  it("masks a value that holds a UTF-16 code unit without its pair, in every form", async () => {
    const value = "Zq8Lw3\uD800Vn5Rt2Yp7K";
    expect(() => variantsOf(value)).not.toThrow();
    expect(wellFormed("a\uD800b\uDC00c\uD83D\uDE00")).toBe("a\uFFFDb\uFFFDc\uD83D\uDE00");
    // The percent forms carry U+FFFD, as a browser writes them.
    expect(variantsOf(value)).toContain(encodeURIComponent(wellFormed(value)));
    const r = new Redactor();
    r.add(value, "app token");
    const out = r.text(
      [
        value,
        JSON.stringify({ t: value }),
        `GET /?t=${encodeURIComponent(wellFormed(value))}`,
        // A text request body as fetch sends it: UTF-8, with U+FFFD in place of the unit.
        `POST / ${await new Request("https://a.example/", { method: "POST", body: value }).text()}`,
      ].join("\n"),
    );
    expect(out).not.toContain("Zq8Lw3");
    const s = new Redactor();
    expect(() => s.maskStream([value], "[masked]")).not.toThrow();
    expect(s.text(`stored: ${value}`)).not.toContain("Zq8Lw3");
  });

  it("masks cookie and storage values with an unpaired unit at either end, and the values after them", () => {
    const token = "esFs9izVUNN1q69Uk2n5vu0PhEdWQMyG";
    const after = "Kd4Hs7Yp2Rt5Vn3Lw8Zq1Mx6Bc9Jf0Ga";
    const bad = ["\uD800", "\uDC00"].flatMap((u) => [`${u}${token}`, `${token}${u}`]);
    // As the storage guard reads them: a cookie the rule masks, a localStorage item, a JSON item.
    const stream: string[] = [];
    for (const value of bad) {
      expect(cookieMaskReason({ name: "__session", value, httpOnly: true })).toBeDefined();
      stream.push(...secretStrings(value), ...secretStrings(JSON.stringify({ t: value })));
    }
    stream.push(...secretStrings(after));
    expect(stream).toContain(after);
    const r = new Redactor();
    expect(() => r.maskStream(stream, "[masked]")).not.toThrow();
    expect(() => r.maskLive(stream, "[masked]")).not.toThrow();
    for (const value of bad) {
      const out = r.text(
        [
          `cookie: ${value}`,
          `localStorage: ${value}`,
          JSON.stringify({ t: value }),
          encodeURIComponent(wellFormed(value)),
        ].join("\n"),
      );
      expect(out).not.toContain(token);
    }
    expect(r.text(`next: ${after}`)).not.toContain(after);
  });

  it("masks a credential parameter that starts with a vault value, and keeps a stand-in whole", () => {
    const r = new Redactor();
    r.addName("alice", "app username");
    const token = "Zq8Lw3Vn5Rt2Yp7Kd4Hs";
    for (const value of [`alice.${token}`, `alice%7C${token}`]) {
      const out = r.text(`https://a.example/cb?session=${value}&page=2`);
      expect(out).not.toContain(token);
      expect(out).toMatch(/session=\[masked:[\w-]+\]&page=2/);
    }
    expect(r.text("https://a.example/p?user=alice&page=2")).toBe(
      "https://a.example/p?user=[vault: app username]&page=2",
    );
    // Brackets are not a mark: a token in them, as written or encoded, is masked.
    for (const value of [`[${token}]`, `%5B${token}%5D`, `%5B%22${token}%22%5D`, `%5Balice.${token}%5D`]) {
      const out = r.text(`https://a.example/cb?session=${value}&page=2`);
      expect(out, value).not.toContain(token);
      expect(out, value).toMatch(/session=\[masked:[\w-]+\]&page=2/);
    }
    for (const mark of ["[redacted]", "%5Bredacted%5D", "[masked]"])
      expect(r.text(`https://a.example/cb?session=${mark}`)).toBe(`https://a.example/cb?session=${mark}`);
  });

  it("hides outside URLs a token learned in a URL after a vault value", () => {
    const r = new Redactor();
    r.addName("alice", "app username");
    const token = "Zq8Lw3Vn5Rt2Yp7Kd4Hs";
    expect(r.text(`https://a.example/cb?session=alice.${token}`)).not.toContain(token);
    for (const text of [`Your session id: alice.${token}`, `{"sid":"alice.${token}"}`]) {
      const out = r.text(text);
      expect(out, text).not.toContain(token);
      expect(out, text).toContain("[vault: app username]");
    }
  });

  it("never lets a vault value break the stand-in another one takes", () => {
    const r = new Redactor();
    r.addName("vault", "app username");
    r.add("ult-0", "other password");
    r.add("Pw-4422-xyz", "app password");
    const out = r.text("https://a.example/p?ref=Pw-4422-xyz&page=2 and vault ult-0");
    expect(out).toBe(
      "https://a.example/p?ref=[vault: app password]&page=2 and [vault: app username] [vault: other password]",
    );
    expect(out).not.toContain("\u{E000}");
    // Nor one that starts or ends with a bracket, at the stand-in's edge.
    const edges = new Redactor();
    edges.add("Pw-4422-xyz", "app password");
    edges.add("]zzzz", "other password");
    edges.add("abc[", "third password");
    for (const url of ["https://a.example/p?ref=Pw-4422-xyzzzzz", "https://a.example/p?ref=abcPw-4422-xyz"]) {
      const shown = edges.text(url);
      expect(shown, url).toContain("[vault: app password]");
      expect(shown, url).not.toContain("\u{E000}");
    }
  });

  it("hides a value a site echoes in a URL under any name, in the encodings URLs use", () => {
    const r = new Redactor();
    const value = "Hunter2:pass/word";
    r.add(value, "app password");
    const once = encodeURIComponent(value);
    const lower = once.replace(/%[0-9A-F]{2}/g, (e) => e.toLowerCase());
    const text = [
      // A site that puts the password in a parameter named for something else.
      `https://app.example.com/app?ref=${once}&step=2`,
      // Lowercase percent escapes, as some servers write them.
      `https://app.example.com/?u=${lower}`,
      // A URL inside another URL's parameter: encoded twice.
      `https://sso.example.com/?next=${encodeURIComponent(`https://app.example.com/?ref=${once}`)}`,
    ].join("\n");
    const out = r.text(text);
    expect(out).not.toContain(once);
    expect(out).not.toContain(lower);
    expect(out).not.toContain(encodeURIComponent(once));
    // The URL encoded inside `next` reads as random, so the URL mask hides that value whole, and
    // the password with it.
    expect(out.match(/\[vault: app password\]/g)?.length).toBe(2);
    expect(out).toMatch(/\?next=\[masked:[\w-]+\]/);
    expect(out).toContain("step=2");
  });

  describe("matches each character in any of its forms, mixed as a browser or a server mixes them", () => {
    const value = `it's "a" {b} c!$@~é<`;
    const hex = (c: string, width: number) => c.charCodeAt(0).toString(16).toUpperCase().padStart(width, "0");
    const forms: [string, string][] = [
      // A page that writes the value into its own address unencoded: the browser escapes only
      // some characters, and different ones in the path, the query and the fragment.
      ["the query a browser writes", new URL(`https://x.example/a?ref=${value}&step=2`).href],
      ["the path a browser writes", new URL(`https://x.example/${value}/b`).href],
      ["the fragment a browser writes", new URL(`https://x.example/a#${value}`).href],
      ["a strict RFC 3986 encoder", encodeURIComponent(value).replace(/[!'()*~]/g, (c) => `%${hex(c, 2)}`)],
      [
        "lowercase escapes, some characters left as they are",
        encodeURIComponent(value)
          .replace(/%[0-9A-F]{2}/g, (e) => e.toLowerCase())
          .replace("%7b", "{"),
      ],
      ["form encoding, encoded twice", encodeURIComponent(new URLSearchParams({ v: value }).toString().slice(2))],
      ["JSON inside JSON", JSON.stringify(JSON.stringify({ p: value }))],
      [
        "JSON with \\u escapes",
        JSON.stringify(value).replace(/[^\x20-\x7e]|[<>&']/g, (c) => `\\u${hex(c, 4).toLowerCase()}`),
      ],
      ["JSON in a URL", `https://x.example/?q=${encodeURIComponent(JSON.stringify({ p: value }))}`],
      [
        "HTML entities in hex, decimal and by name",
        value
          .replace(/'/g, "&#x27;")
          .replace(/"/g, "&#34;")
          .replace(/</g, "&lt;")
          .replace(/é/g, "&#233;")
          .replace(/\$/g, "&#X24;"),
      ],
      ["HTML apostrophe by name", value.replace(/'/g, "&apos;").replace(/</g, "&#x3C;")],
    ];
    for (const [name, text] of forms)
      it(name, () => {
        const r = new Redactor();
        r.add(value, "app password");
        expect(text, "the form differs from the value").not.toContain(value);
        const out = r.text(`before ${text} after`);
        expect(out, out).toContain("[vault: app password]");
        expect(out).toMatch(/^before /);
        expect(out).toMatch(/ after$/);
        expect(r.covers(text)).toBe(true);
      });

    it("util.inspect's escaped quote when the text around the value holds the other quotes", () => {
      const r = new Redactor();
      r.add("it's mine\\x", "app password");
      const text = inspect({ body: `{"p":"it's mine\\x"} \`t\`` });
      expect(text).toContain("\\'");
      expect(r.text(text)).toContain("[vault: app password]");
    });

    it("a name, in any case and only as a whole word", () => {
      const r = new Redactor();
      r.addName("user'a{b}", "app username");
      expect(r.text("https://x.example/?u=User'A%7Bb%7D&x=1")).toBe("https://x.example/?u=[vault: app username]&x=1");
      expect(r.text("user'a{b}c")).toBe("user'a{b}c");
    });

    it("leaves text without the value alone, and stays linear on a run that almost matches", () => {
      const r = new Redactor();
      r.add(`${"\\".repeat(30)}z`, "app password");
      r.add(`${"%".repeat(24)}z`, "app passkey");
      // Each of these characters could take several lengths of the run: a search that tried every
      // split would never finish.
      const text = `${"\\".repeat(4000)}y ${"%25".repeat(4000)}y ${"%".repeat(4000)}y`;
      expect(r.text(text)).toBe(text);
      expect(r.text("nothing here, step=2")).toBe("nothing here, step=2");
    });
  });

  it("hides a large masked value whole, as main did, and never fails a result over it", () => {
    const r = new Redactor();
    r.add("s3cret-value", "app password");
    // A data URL a site keeps in storage: 64 KB with thousands of +, / and =.
    const big = `data:image/png;base64,${Buffer.from(Array.from({ length: 48_000 }, (_, i) => (i * 7919) % 256)).toString("base64")}`;
    r.addMasked(big, "[masked]");
    const text = `<img src="${big}"> s3cret-value ${encodeURIComponent(big)}`;
    const out = r.text(text);
    expect(out).toBe('<img src="[masked]"> [vault: app password] [masked]');
    expect(r.covers(big)).toBe(true);
  });

  it("matches a long value only whole, so a run that almost matches it costs no more than a short one", () => {
    const r = new Redactor();
    // Longer than the per-character limit: whole-value forms only.
    const long = `${'"'.repeat(300)}abc`;
    r.add(long, "app password");
    r.addField(`${"'".repeat(300)}xyz`, "[field]");
    const text = `abc xyz ${`${'"'.repeat(299)}' `.repeat(3000)}`;
    const t = performance.now();
    expect(r.text(text)).toBe(text);
    expect(performance.now() - t).toBeLessThan(2000);
    expect(r.text(JSON.stringify({ p: long }))).toBe('{"p":"[vault: app password]"}');
  });

  it("keeps a value a page can fill to its whole forms, so the page cannot make a result slow", () => {
    const r = new Redactor();
    // A password field the page filled itself, and a text full of runs that almost match it.
    const filled = `${"\\".repeat(60)}abc`;
    r.addField(filled, "[field]");
    r.addFromPage(`${"<".repeat(60)}xyz`, "sensitive value");
    const text = `abc xyz ${"\\".repeat(500_000)} ${"<".repeat(500_000)}`;
    const t = performance.now();
    expect(r.text(text)).toBe(text);
    expect(performance.now() - t).toBeLessThan(2000);
    expect(r.text(`p=${filled}&q=${encodeURIComponent(filled)}`)).toBe("p=[field]&q=[field]");
    // A vault value the page also shows keeps its vault entry, and every form of it.
    r.add("it's mine", "app password");
    r.addFromPage("it's mine", "sensitive value");
    expect(r.text(new URL("https://x.example/?p=it's mine").href)).toBe("https://x.example/?p=[vault: app password]");
  });

  it("lets a vault value that a page showed first keep every form of the vault's entry", () => {
    const r = new Redactor();
    // The page shows the value before the vault names it: the vault's entry wins either way.
    r.addFromPage("user'a{b}", "sensitive value");
    r.addName("user'a{b}", "app username");
    r.addFromPage("it's mine", "sensitive value");
    r.add("it's mine", "app password");
    expect(r.text("https://x.example/?u=User'A%7Bb%7D&p=it's%20mine")).toBe(
      "https://x.example/?u=[vault: app username]&p=[vault: app password]",
    );
    expect(r.text("user'a{b}c")).toBe("user'a{b}c");
  });

  it("redacts a server's stderr with every redactor that asked", () => {
    const r = new Redactor();
    r.add("s3cret-value", "local password");
    const written: string[] = [];
    const stream = { write: (chunk: unknown) => (written.push(String(chunk)), true) } as unknown as NodeJS.WriteStream;
    const stop = redactStream(stream, r);
    stream.write("turno-browser-mcp: needs a new sign-in at https://x.example/?u=s3cret-value\n");
    stop();
    stream.write("after s3cret-value\n");
    expect(written).toEqual([
      "turno-browser-mcp: needs a new sign-in at https://x.example/?u=[vault: local password]\n",
      "after s3cret-value\n",
    ]);
  });

  it("hides a value as util.inspect quotes it, with ', \" and ` in it together", () => {
    const value = 'it\'s "my" `pass` 42';
    const r = new Redactor();
    r.add(value, "local password");
    const error = Object.assign(new Error("failed"), { body: value });
    for (const text of [inspect(error), inspect({ url: value }), inspect(value)]) {
      expect(inspect(value).slice(1, -1), "the escaped form differs from the value").not.toBe(value);
      const out = r.text(text);
      expect(out, text).toContain("[vault: local password]");
      expect(out, text).not.toContain(inspect(value).slice(1, -1));
    }
  });

  it("prints a fatal error or an unhandled rejection through the redactor, and exits with 1", () => {
    const lib = pathToFileURL(fileURLToPath(new URL("../dist/redact.js", import.meta.url))).href;
    const code = `import { Redactor, redactStream } from ${JSON.stringify(lib)};
      const r = new Redactor(); r.add("s3cret-value", "local password"); r.add("it's-hidden", "local passkey");
      redactStream(process.stderr, r);
      const cause = new Error("upstream said s3cret-value");
      const error = Object.assign(new Error("failed at https://x.example/?ref=s3cret-value", { cause }), { body: "u=s3cret-value" });
      const how = process.argv[1];
      if (how === "reject") Promise.reject(error);
      else if (how === "object") throw { url: "https://x.example/?ref=s3cret-value" };
      // util.inspect escapes the ' of the value because the text around it holds " and \`.
      else if (how === "quotes") throw Object.assign(new Error("failed"), { body: '{"p":"it\\'s-hidden"} \`t\` s3cret-value' });
      else throw error;`;
    for (const how of ["throw", "reject", "object", "quotes"]) {
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", code, how], { encoding: "utf8" });
      expect(run.status, how).toBe(1);
      if (how === "quotes") {
        expect(run.stderr, how).toContain("[vault: local passkey]");
        expect(run.stderr, how).not.toContain("s-hidden");
        expect(run.stderr, how).not.toContain("s3cret-value");
        continue;
      }
      expect(run.stderr, how).toContain("?ref=[vault: local password]");
      expect(run.stderr, how).not.toContain("s3cret-value");
      expect(run.stderr, how).not.toContain("[object Object]");
      if (how !== "object") {
        // The cause and the error's own properties, as Node itself would print them.
        expect(run.stderr, how).toContain("upstream said [vault: local password]");
        expect(run.stderr, how).toContain("u=[vault: local password]");
      }
    }
  });

  it("redacts every text part and structured content, and leaves images alone", () => {
    const r = new Redactor();
    r.add("alice@example.com", "github username");
    const result = r.result({
      content: [
        { type: "text", text: "Signed in as alice@example.com" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
      structuredContent: { user: "alice@example.com" },
    });
    expect(result.content[0]).toEqual({ type: "text", text: "Signed in as [vault: github username]" });
    expect(result.content[1]).toEqual({ type: "image", data: "abc", mimeType: "image/png" });
    expect(result.structuredContent).toEqual({ user: "[vault: github username]" });
  });

  it("forgets a one-time code after its time, and ignores values too short to hide safely", () => {
    const r = new Redactor();
    r.add("123456", "github one-time code", 1000, 0);
    r.add("ab", "short");
    expect(r.text("code 123456 ab", 500)).toBe("code [vault: github one-time code] ab");
    expect(r.text("code 123456", 2000)).toBe("code 123456");
  });

  it("hides a vault username in a URL's query as a whole word, and masks the URL's credentials around it", () => {
    const r = new Redactor();
    r.addName("jsmith", "app username");
    const token = "Ab3dE5fG7hJ9kL1mN2pQ";
    const out = r.text(
      [
        `Page URL: https://app.example/users?user=jsmith&session=${token}&page=2`,
        `<a href="dl?who=JSmith&token=${token}">Get</a>`,
        "https://app.example/users?user=jsmithson&page=2",
      ].join("\n"),
    );
    expect(out).not.toContain(token);
    expect(out).not.toMatch(/user=jsmith&|who=JSmith/);
    expect(out).toMatch(/\?user=\[vault: app username\]&session=\[masked:[\w-]+\]&page=2/);
    expect(out).toMatch(/dl\?who=\[vault: app username\]&token=\[masked:[\w-]+\]/);
    // Another name that starts with it is a different word.
    expect(out).toContain("?user=jsmithson&page=2");
  });
});

describe("browser_login's recording guard", () => {
  it("names each option that would keep the filled values", () => {
    expect(recordingReason({})).toBeUndefined();
    expect(recordingReason({ saveSession: true })).toMatch(/--save-session/);
    expect(recordingReason({ saveVideo: { width: 800, height: 600 } })).toMatch(/video/);
    expect(recordingReason({ browser: { contextOptions: { recordHar: { path: "x.har" } } } })).toMatch(/HAR/);
    // The capability records nothing until the agent starts a trace or a video: checked per call.
    expect(recordingReason({ capabilities: ["devtools"] })).toBeUndefined();
  });
});

describe("VaultGuard reach between tabs", () => {
  /** A page of one frame whose origin reads `origin`, and whose isolation reads `isolated`. */
  const fakePage = (context: object, url: string, isolated?: boolean): Page => {
    const origin = new URL(url).origin;
    const frame = {
      url: () => url,
      isDetached: () => false,
      evaluate: async (fn: unknown) => {
        const source = String(fn);
        if (source.includes("originAgentCluster")) return [origin, isolated];
        if (source.includes("self.origin")) return origin;
        return undefined;
      },
    };
    return {
      frames: () => [frame],
      mainFrame: () => frame,
      context: () => context,
      isClosed: () => false,
      on: () => undefined,
      off: () => undefined,
      once: () => undefined,
    } as unknown as Page;
  };
  const near = async (isolated: boolean | undefined, other: string) => {
    const guard = new VaultGuard();
    const context = {};
    guard.mark(fakePage(context, "https://login.example.com/login", isolated));
    const page = fakePage(context, other);
    return { nearby: await guard.holdsNearby(page), now: guard.heldNear(page, () => undefined) };
  };

  it("counts a page of the same site when the filled frame does not report origin isolation", async () => {
    // Firefox has no originAgentCluster and allows document.domain.
    expect(await near(undefined, "https://news.example.com/")).toEqual({ nearby: "same", now: true });
    expect(await near(false, "https://news.example.com/")).toEqual({ nearby: "same", now: true });
  });

  it("judges by origin when the filled frame reports origin isolation, and leaves another site out", async () => {
    expect(await near(true, "https://news.example.com/")).toEqual({ nearby: undefined, now: false });
    expect(await near(true, "https://login.example.com/other")).toEqual({ nearby: "same", now: true });
    expect(await near(undefined, "https://news.example.org/")).toEqual({ nearby: undefined, now: false });
  });
});

describe("VaultGuard keeps the fields browser_login filled", () => {
  /** A page of one frame whose document keeps what the guard's isolated world sets, until it navigates. */
  const fakePage = () => {
    let held: unknown;
    const listeners = new Map<string, ((frame: unknown) => void)[]>();
    const frame = {
      url: () => "https://login.example.com/login",
      isDetached: () => false,
      evaluate: async (fn: unknown, arg?: unknown) => {
        const source = String(fn);
        if (source.includes("__turnoVaultHeld =")) held = arg;
        else if (source.includes("__turnoVaultHeld")) return held;
        return undefined;
      },
    };
    const on = (name: string, fn: (frame: unknown) => void) => {
      listeners.set(name, [...(listeners.get(name) ?? []), fn]);
    };
    const page = {
      frames: () => [frame],
      mainFrame: () => frame,
      context: () => ({}),
      isClosed: () => false,
      on,
      once: on,
      off: () => undefined,
    } as unknown as Page;
    /** Another document in the main frame: the guard's mark is gone. */
    const navigate = () => {
      held = undefined;
      for (const fn of listeners.get("framenavigated") ?? []) fn(frame);
    };
    const close = () => {
      for (const fn of listeners.get("close") ?? []) fn(frame);
    };
    return { page, navigate, close };
  };
  const field = () => ({ evaluate: async () => undefined }) as unknown as Locator;

  /** A node a fill went into, which counts its disposals. */
  const node = () => {
    const n = { disposed: 0, dispose: async () => void n.disposed++ };
    return n as typeof n & ElementHandle;
  };

  it("for the held page until its hold ends, and none from an earlier hold after the page is held again", async () => {
    const guard = new VaultGuard();
    const { page, navigate } = fakePage();
    const [user, pw, code] = [field(), field(), field()];
    guard.mark(page);
    await guard.markFields(page, [user, pw]);
    await guard.markFields(page, [code]);
    const [into, moved] = [node(), node()];
    guard.keepNodes(page, pw, [into]);
    guard.keepNodes(page, pw, [moved]);
    expect(guard.keptFields(page)).toEqual([
      { locator: user, nodes: [] },
      { locator: pw, nodes: [into, moved] },
      { locator: code, nodes: [] },
    ]);
    // Another document ends the hold.
    navigate();
    await guard.settled();
    expect(guard.holds(page)).toBe(false);
    expect(guard.keptFields(page)).toEqual([]);
    const again = field();
    guard.mark(page);
    await guard.markFields(page, [again]);
    expect(guard.keptFields(page)).toEqual([{ locator: again, nodes: [] }]);
  });

  it("disposes of the nodes the fills went into when the hold ends, and not before", async () => {
    const guard = new VaultGuard();
    const { page, navigate } = fakePage();
    const pw = field();
    guard.mark(page);
    await guard.markFields(page, [pw]);
    const into = node();
    guard.keepNodes(page, pw, [into]);
    await guard.settled();
    expect(into.disposed).toBe(0);
    navigate();
    await guard.settled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(into.disposed).toBe(1);
  });

  it("forgets them as the page closes, and disposes of their nodes", async () => {
    const guard = new VaultGuard();
    const { page, close } = fakePage();
    guard.mark(page);
    const kept = field();
    await guard.markFields(page, [kept]);
    const into = node();
    guard.keepNodes(page, kept, [into]);
    expect(guard.keptFields(page)).toEqual([{ locator: kept, nodes: [into] }]);
    close();
    expect(guard.keptFields(page)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(into.disposed).toBe(1);
  });
});
