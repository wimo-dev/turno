import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redact.js";
import type { ToolResult } from "../src/upstream.js";

/** Credentials in the query and fragment of every URL a result shows (`url-mask.ts`). */

/** A redactor whose marks count up from 1, so the expected text can be written out. */
function counted(): Redactor {
  let n = 0;
  return new Redactor({ markId: () => String(++n) });
}

const T1 = "Ab3dE5fG7hJ9kL1m";
const T2 = "73920184";
const T3 = "QwErTy7890uIoPzX";
const T4 = "Zx8Cv7Bn6Mq5Wr4Ty3Ui";

/**
 * How the time to mask a text grows with its length: the exponent of a least-squares fit of the
 * time per text against the length on a log-log scale, over the text at 200, 400, 800 and 1,600 KB.
 * Linear time gives about 1, quadratic 2. Each size is timed as a batch of the same total length,
 * 1,600 KB (the 200 KB text masked 8 times, the 1,600 KB one once), so a busy machine that shares
 * the CPU slows every batch alike: timed one text each, the short ones fit between two turns of
 * another process and the long ones never do, which steepens the fit. Each size is masked once to
 * warm up, then timed in three rounds that go through every size, and its quickest batch counts,
 * since a pause only ever adds time.
 */
function growth(
  mask: (text: string) => unknown,
  text: (bytes: number) => string,
): { exponent: number; ratios: string } {
  const sizes = [200_000, 400_000, 800_000, 1_600_000];
  const texts = sizes.map(text);
  for (const t of texts) mask(t);
  const largest = sizes[sizes.length - 1]!;
  const quickest = sizes.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < 3; round++)
    texts.forEach((t, i) => {
      const times = largest / sizes[i]!;
      const start = performance.now();
      for (let k = 0; k < times; k++) mask(t);
      quickest[i] = Math.min(quickest[i]!, (performance.now() - start) / times);
    });
  const best = quickest.map((q) => q / Math.max(quickest[0]!, 0.001));
  const xs = sizes.map(Math.log);
  const ys = best.map(Math.log);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const [mx, my] = [mean(xs), mean(ys)];
  const exponent = xs.reduce((a, x, i) => a + (x - mx) * (ys[i]! - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  return { exponent, ratios: sizes.map((n, i) => `${n / 1000} KB ${best[i]!.toFixed(2)}x`).join(", ") };
}

/**
 * The most the exponent may be: linear masking measured 0.9 to 1.4 here across every shape below,
 * on a loaded machine too, and a quadratic one is 2.
 */
const LINEAR_AT_MOST = 1.7;

describe("URL credentials in what the model reads", () => {
  it("masks parameters named like a credential, keeps the rest, and gives each value one mark", () => {
    const r = counted();
    const out = r.text(
      `### Open tabs\n- 0: (current) [Dashboard](https://app.example.com/app?session=${T1}&sig=${T2}&auth=${T3}&page=2)`,
    );
    expect(out).toContain("https://app.example.com/app?session=[masked:1]&sig=[masked:2]&auth=[masked:3]&page=2");
    // The same value is the same mark in the next result.
    expect(r.text(`Page URL: https://app.example.com/next?key2=${T1}`)).toBe(
      "Page URL: https://app.example.com/next?key2=[masked:1]",
    );
  });

  it("masks a random-looking value whatever its name, and leaves plain values readable", () => {
    const r = counted();
    expect(r.text("https://a.example/cb?state=8f3K9dL2mQ7xR4tZ1vB6&q=blue+shoes&lang=es&v=2")).toBe(
      "https://a.example/cb?state=[masked:1]&q=blue+shoes&lang=es&v=2",
    );
  });

  it("reads fragments, paths without a host and URL-encoded names", () => {
    const r = counted();
    expect(r.text("https://a.example/#access_token=xyzXYZ0123456789abc&expires_in=3600&token_type=Bearer")).toBe(
      "https://a.example/#access_token=[masked:1]&expires_in=3600&token_type=Bearer",
    );
    expect(r.text('- link "Home" [ref=e3]:\n  - /url: /app/home?sid=abcd1234efgh&tab=1')).toBe(
      '- link "Home" [ref=e3]:\n  - /url: /app/home?sid=[masked:2]&tab=1',
    );
    expect(r.text("https://a.example/#/route?api%5Fkey=k3y-v4lue-12")).toBe(
      "https://a.example/#/route?api%5Fkey=[masked:3]",
    );
    // An OAuth callback's code.
    expect(r.text("(https://a.example/callback?code=4/0AbCdEf&scope=email)")).toBe(
      "(https://a.example/callback?code=[masked:4]&scope=email)",
    );
  });

  it("hides a random value seen in a URL wherever it shows up next", () => {
    const r = counted();
    r.text(`https://app.example.com/app?session=${T1}&sig=${T2}`);
    const out = r.text(`"${T1}" and ${T2}`);
    expect(out).toBe(`"[masked:1]" and ${T2}`);
  });

  it("hides a value a URL teaches in the rest of the same text", () => {
    const r = counted();
    expect(r.text(`https://app.example.com/app?session=${T1} then "${T1}" in the page`)).toBe(
      'https://app.example.com/app?session=[masked:1] then "[masked:1]" in the page',
    );
  });

  const V = "012a".repeat(6);
  const base = "https://app.example.com";
  const pair = `/?copy=${V}&token=${V}`;
  const marked = "/?copy=[masked:1]&token=[masked:1]";
  it.each([
    [pair, marked],
    [
      `/?next=https%3A%2F%2Fb.example.com%2Fcb%3Fx%3D${V}&token=${V}`,
      "/?next=https%3A%2F%2Fb.example.com%2Fcb%3Fx%3D%5Bmasked%3A1%5D&token=[masked:1]",
    ],
    [`/?x=${V}&next=%2Fcb%3Ftoken%3D${V}`, "/?x=[masked:1]&next=%2Fcb%3Ftoken%3D%5Bmasked%3A1%5D"],
    ["/a+b+cdef?token=a%2Bb%2Bcdef", "/[masked:1]?token=[masked:1]"],
    ["/abcd+efgh+ijkl?token=abcd+efgh+ijkl", "/abcd+efgh+ijkl?token=[masked:1]"],
    [`/caf%C3%A9${V}%F0%9F%98%80${V}x?token=${V}`, "/caf%C3%A9[masked:1]%F0%9F%98%80[masked:1]x?token=[masked:1]"],
    ["/?copy=nullnull&token=null", "/?copy=nullnull&token=[masked:1]"],
    [`/?token=${V}#${V}`, "/?token=[masked:1]#[masked:1]"],
    [`/#/page/${V}?token=${V}`, "/#/page/[masked:1]?token=[masked:1]"],
    [`/?token=${V}#other`, "/?token=[masked:1]#other"],
    [`/?next=%2F${V}%3Fx%3D1&token=${V}`, "/?next=%2F%5Bmasked%3A1%5D%3Fx%3D1&token=[masked:1]"],
    [`/?token=${V}&copy=${V}`, "/?token=[masked:1]&copy=[masked:1]"],
    [`${pair} ${base}${pair}`, `${marked} ${base}${marked}`],
    [`${pair} Title: ${V}`, `${marked} Title: [masked:1]`],
    ["/item/abc123?token=abc123", "/item/[masked:1]?token=[masked:1]"],
    ["/?html=preabc123%20a%62c123post&token=abc123", "/?html=pre[masked:1]%20[masked:1]post&token=[masked:1]"],
    ["/1?copy=1&token=1", "/1?copy=1&token=[masked:1]"],
  ])("marks copies within one URL occurrence in %s", (input, expected) => {
    expect(counted().text(base + input)).toBe(base + expected);
  });

  it.each([
    [`next=%2Fcb%3Fx%3D1%23${V}`, "next=%2Fcb%3Fx%3D1%23%5Bmasked%3A1%5D"],
    [`next=%2Fcb%3Fx%3D1%23${V}%2F${V}`, "next=%2Fcb%3Fx%3D1%23%5Bmasked%3A1%5D%2F%5Bmasked%3A1%5D"],
    [V, "[masked:1]"],
    [`a=1&${V}`, "a=1&[masked:1]"],
    [`%30${V.slice(1)}`, "[masked:1]"],
    [`next=%2Fcb%3Fx%3D1%23${V}%26q%3D2`, "next=%2Fcb%3Fx%3D1%23%5Bmasked%3A1%5D%26q%3D2"],
    [`next=%2Fcb%3Fx%3D1%3B${V}%26q%3D2`, "next=%2Fcb%3Fx%3D1%3B%5Bmasked%3A1%5D%26q%3D2"],
    [`a=1;${V}`, "a=1;[masked:1]"],
    ["next=%2Fcb%3Fx%3D1%23frag", "next=%2Fcb%3Fx%3D1%23frag"],
    ["flag", "flag"],
    [`${V}=1`, "[masked:1]=1"],
    [`a=1&x${V}=2`, "a=1&x[masked:1]=2"],
    [`next=/cb?${V}=1`, "next=/cb?[masked:1]=1"],
    [`next=%2Fcb%3Fx%3D1%23${V}%3Fq%3D2`, "next=%2Fcb%3Fx%3D1%23%5Bmasked%3A1%5D%3Fq%3D2"],
    [`next=%2Fcb%3F${V}%3D1`, "next=%2Fcb%3F%5Bmasked%3A1%5D%3D1"],
    ["next=%2Fcb%3Fname%3D1&flag=2", "next=%2Fcb%3Fname%3D1&flag=2"],
  ])("marks copies in %s, and puts back only the parameter's own mark", (query, expected) => {
    const r = counted();
    const input = `https://a.example.com/p?${query}&token=${V}`;
    const shown = r.text(input);
    expect(shown).toBe(`https://a.example.com/p?${expected}&token=[masked:1]`);
    if (shown === input.replace(V, "[masked:1]")) expect(r.restoreUrl(shown)).toBe(input);
    else expect(() => r.restoreUrl(shown)).toThrow(/turno never showed it|only put back where it was shown/);
  });

  it("reads a fragment item as the path, a `+` as itself", () => {
    const r = counted();
    const value = "abcd+efgh+ijkl";
    expect(r.text(`${base}/r/${value}?token=${value}#/r/${value}`)).toBe(
      `${base}/r/${value}?token=[masked:1]#/r/${value}`,
    );
  });

  it("marks a copy in an item with no `=` in the fragment", () => {
    const r = counted();
    const shown = r.text(`https://a.example.com/p?x=1#a=1&${V}&token=${V}`);
    expect(shown).toBe("https://a.example.com/p?x=1#a=1&[masked:1]&token=[masked:1]");
    expect(() => r.restoreUrl(shown)).toThrow(/turno never showed it|only put back where it was shown/);
  });

  it.each([
    [`/p;${V}`, "/p;[masked:1]"],
    [`/p;a,${V}`, "/p;a,[masked:1]"],
    [`/p;${V}/q`, "/p;[masked:1]/q"],
    [`/p;k=${V}`, "/p;k=[masked:1]"],
    [`/p;k=a,${V}`, "/p;k=a,[masked:1]"],
    [`/p;${V},k=1`, "/p;[masked:1],k=1"],
    ["/p;v=1;flag", "/p;v=1;flag"],
  ])("marks copies in the path's matrix parameters in %s, and never puts them back", (path, expected) => {
    const r = counted();
    const input = `https://a.example.com${path}?token=${V}`;
    const shown = r.text(input);
    expect(shown).toBe(`https://a.example.com${expected}?token=[masked:1]`);
    if (shown === input.replace(V, "[masked:1]")) expect(r.restoreUrl(shown)).toBe(input);
    else expect(() => r.restoreUrl(shown)).toThrow(/turno never showed it|only put back where it was shown/);
  });

  it("marks a matrix copy after a segment masked whole, and leaves a link's host as written", () => {
    expect(counted().text(`https://a.example.com/${T4};${V}?token=${V}`)).toBe(
      "https://a.example.com/[masked:1];[masked:2]?token=[masked:2]",
    );
    expect(counted().text(`//h.example.com;${V}/x?token=${V}`)).toBe(`//h.example.com;${V}/x?token=[masked:1]`);
  });

  it("reads a matrix parameter with no `=` as the path, a `+` as itself", () => {
    const r = counted();
    const value = "abcd+efgh+ijkl";
    expect(r.text(`${base}/r;${value}?token=${value}`)).toBe(`${base}/r;${value}?token=[masked:1]`);
    expect(r.text(`${base}/r;${value}?token=${encodeURIComponent(value)}`)).toBe(
      `${base}/r;[masked:2]?token=[masked:2]`,
    );
  });

  it("preserves an inner parameter mark before a path copy", () => {
    expect(counted().text(`${base}/x&foo=${T4}&id=${V}.html?token=${V}`)).toBe(
      `${base}/x&foo=[masked:1]&id=[masked:2].html?token=[masked:2]`,
    );
  });

  it("marks a copy in a raw name inside an encoded value, and keeps the rest of the name", () => {
    expect(counted().text(`${base}/?next=%2Fa%3Fu%3Dq?${V}x=1&token=${V}`)).toBe(
      `${base}/?next=%2Fa%3Fu%3Dq?[masked:1]x=1&token=[masked:1]`,
    );
  });

  it("still masks an encoded credential that sits inside a raw name", () => {
    expect(counted().text(`${base}/?next=/cb?a%3Ftoken%3D${V}=1`)).toBe(
      `${base}/?next=/cb?a%3Ftoken%3D%5Bmasked%3A2%5D`,
    );
  });

  it("writes a rewritten encoded separator as %3D", () => {
    expect(counted().text(`${base}/?next=%2Fcb%3ftoken%3dabcdefgh`)).toBe(
      `${base}/?next=%2Fcb%3ftoken%3D%5Bmasked%3A1%5D`,
    );
  });

  it("does not number parameters inside a fully masked path segment", () => {
    expect(counted().text(`${base}/x&session=${T4}?token=${V}`)).toBe(`${base}/[masked:1]?token=[masked:2]`);
  });

  it("rejects restoring a word copy outside its source", () => {
    const r = counted();
    const shown = r.text(`${base}/?copy=correcthorsebattery&password=correcthorsebattery`);
    expect(() => r.restoreUrl(shown)).toThrow(/only put back where it was shown/);
    expect(shown).toBe(base + "/?copy=[masked:1]&password=[masked:1]");
  });

  it("rejects restoring an encoded token outside its nested value", () => {
    const r = counted();
    r.text(`${base}/?next=/cb?x=a%3Ftoken%3D${V}`);
    expect(() => r.restoreUrl(base + "/?next=%3Ftoken%3D[masked:1]")).toThrow(/only put back where it was shown/);
  });

  it("keeps the authority, other parameter names and later URLs intact", () => {
    const r = counted();
    const prefix = `https://${V}.example.com/?a${V.slice(1)}=1&token=`;
    expect(r.text(prefix + V)).toBe(prefix + "[masked:1]");
    expect(r.text(`${base}/?copy=${V}`)).toBe(`${base}/?copy=${V}`);
  });

  it("hides a plain value under a secret's name as a whole word, and an everyday word under another name nowhere else", () => {
    const r = counted();
    // A long password of letters only: hidden in the text by a mark that names no URL.
    expect(r.text("https://app.example.com/login?user=ana&password=sunshine said sunshine, not sunshines")).toBe(
      "https://app.example.com/login?user=ana&password=[masked:1] said [masked], not sunshines",
    );
    expect(r.text("Sunshine")).toBe("[masked]");
    // With a digit or a symbol: by its own mark.
    expect(r.text("https://app.example.com/x?client_secret=kettle7&otp=4821 kettle7 4821 48210")).toBe(
      "https://app.example.com/x?client_secret=[masked:2]&otp=[masked:3] [masked:2] [masked:3] 48210",
    );
    // The user info's password is one too, hidden by the mark the user info reads.
    expect(r.text("https://ana:lantern9@app.example.com/ then lantern9")).toBe(
      "https://[masked]@app.example.com/ then [masked]",
    );
    // A value such a name holds that is not a secret, or one too short to hide in a text.
    expect(r.text("https://app.example.com/x?auth=basic&remember_token=null&pwd=abc basic null abc")).toBe(
      "https://app.example.com/x?auth=[masked:4]&remember_token=[masked:5]&pwd=[masked:6] basic null abc",
    );
    // Credential names that also hold everyday words: masked in the URL, never hidden in the text.
    expect(
      r.text("https://app.example.com/x?code=home&key=layout&sig=73920184&state=open home layout 73920184 open"),
    ).toBe(
      "https://app.example.com/x?code=[masked:7]&key=[masked:8]&sig=[masked:9]&state=open home layout 73920184 open",
    );
  });

  it("hides a word of letters only by an unnumbered mark when it is long, and not at all when it is short", () => {
    const r = counted();
    expect(r.text("https://app.example.com/login?password=welcome Welcome back!")).toBe(
      "https://app.example.com/login?password=[masked:1] Welcome back!",
    );
    expect(r.text("https://app.example.com/data?apikey=demo Examples are for demo purposes.")).toBe(
      "https://app.example.com/data?apikey=[masked:2] Examples are for demo purposes.",
    );
    const long = r.text("https://app.example.com/login?password=correcthorsebattery then correcthorsebattery");
    expect(long).toBe("https://app.example.com/login?password=[masked:3] then [masked]");
    expect(r.text("https://app.example.com/login?password=hunter42 then hunter42")).toBe(
      "https://app.example.com/login?password=[masked:4] then [masked:4]",
    );
  });

  it("never replaces a hidden word inside a later URL, nor learns a value that reads as a name", () => {
    const r = counted();
    // A placeholder equal to its name, or a credential's name: masked in the URL, learned nowhere.
    expect(r.text("https://app.example.com/docs?api_key=API_KEY&password=password Set API_KEY and password")).toBe(
      "https://app.example.com/docs?api_key=[masked:1]&password=[masked:2] Set API_KEY and password",
    );
    const later = r.text(`https://app.example.com/v1/items?api_key=${T1}&page=2`);
    expect(later).toBe("https://app.example.com/v1/items?api_key=[masked:3]&page=2");
    expect(r.restoreUrl(later)).toBe(`https://app.example.com/v1/items?api_key=${T1}&page=2`);
    // A word hidden in the text stays as it is in a later URL's path and names.
    expect(r.text("https://app.example.com/x?password=admin42 admin42")).toBe(
      "https://app.example.com/x?password=[masked:4] [masked:4]",
    );
    expect(r.text("https://app.example.com/x?password=administrators administrators")).toBe(
      "https://app.example.com/x?password=[masked:5] [masked]",
    );
    expect(r.text("https://app.example.com/x?password=admin admin")).toBe(
      "https://app.example.com/x?password=[masked:6] admin",
    );
    const urls = `https://app.example.com/admin42/users?admin42=1 https://app.example.com/administrators/admin/list?view=administrators&token=${T2}`;
    const out = r.text(`${urls} by admin42`);
    expect(out).toBe(
      "https://app.example.com/admin42/users?admin42=1 https://app.example.com/administrators/admin/list?view=administrators&token=[masked:7] by [masked:4]",
    );
    const [first = "", second = ""] = out.split(" ");
    expect(r.restoreUrl(first)).toBe("https://app.example.com/admin42/users?admin42=1");
    expect(r.restoreUrl(second)).toBe(
      `https://app.example.com/administrators/admin/list?view=administrators&token=${T2}`,
    );
  });

  it("hides a value in the text only under a name whose end says it is a secret, auth only as the whole name", () => {
    const r = counted();
    // Names that describe a credential: masked in the URL, never hidden in the text.
    expect(
      r.text(
        "https://app.example.com/x?auth_provider=idp42&auth_method=mail7&password_policy=level3x&passwordless=magic9 idp42 mail7 level3x magic9",
      ),
    ).toBe(
      "https://app.example.com/x?auth_provider=[masked:1]&auth_method=[masked:2]&password_policy=[masked:3]&passwordless=[masked:4] idp42 mail7 level3x magic9",
    );
    expect(
      r.text(
        "https://app.example.com/x?api_key=kettle7&access_token=fern42&client_secret=pine88&user_password=oak123&auth=elm9x kettle7 fern42 pine88 oak123 elm9x",
      ),
    ).toBe(
      "https://app.example.com/x?api_key=[masked:5]&access_token=[masked:6]&client_secret=[masked:7]&user_password=[masked:8]&auth=[masked:9] [masked:5] [masked:6] [masked:7] [masked:8] [masked:9]",
    );
    // A name that ends in auth names a way to sign in.
    expect(r.text("https://app.example.com/x?oauth=idp7x&social_auth=net88 idp7x net88")).toBe(
      "https://app.example.com/x?oauth=[masked:10]&social_auth=[masked:11] idp7x net88",
    );
  });

  it("learns a password that holds a credential's word, and reads letters joined by - _ or a space as a word", () => {
    const r = counted();
    expect(r.text("https://app.example.com/x?password=Password1 Password1")).toBe(
      "https://app.example.com/x?password=[masked:1] [masked:1]",
    );
    expect(r.text("https://app.example.com/x?password=Secret2024! Secret2024!")).toBe(
      "https://app.example.com/x?password=[masked:2] [masked:2]",
    );
    // Short words joined by a hyphen are still a short word: masked in the URL only.
    expect(r.text("https://app.example.com/x?auth=sign-in Sign-in here")).toBe(
      "https://app.example.com/x?auth=[masked:3] Sign-in here",
    );
    expect(r.text("https://app.example.com/x?password=correct-horse correct-horse")).toBe(
      "https://app.example.com/x?password=[masked:4] [masked]",
    );
    // Letters are counted as characters, in NFC: four letters outside the BMP are four, not eight.
    const four = "\u{1D4B6}\u{1D4B7}\u{1D4B8}\u{1D4B9}";
    expect(r.text(`https://app.example.com/x?password=${four} ${four}`)).toBe(
      `https://app.example.com/x?password=[masked:5] ${four}`,
    );
    const nfd = "contrasen\u0303a";
    expect(r.text(`https://app.example.com/x?password=${encodeURIComponent(nfd)} ${nfd}`)).toBe(
      "https://app.example.com/x?password=[masked:6] [masked]",
    );
  });

  it("leaves a learned word as it is in a path without a scheme, and the URL it belongs to opens", () => {
    const r = counted();
    expect(r.text("https://app.example.com/x?password=hunter42&pwd=administrators")).toBe(
      "https://app.example.com/x?password=[masked:1]&pwd=[masked:2]",
    );
    for (const text of [
      "app.example.com/hunter42/users",
      "see localhost:3000/hunter42 now",
      "go to /administrators/list",
      '{"b":"/administrators/list"}',
      "[id]: /administrators/list",
      "https%3A%2F%2Fapp.example.com%2Fhunter42%2Fu",
      "app.example.com?next=administrators",
      "app.example.com#hunter42",
      "hunter42.example.com",
      "administrators.example.com:8080?a=1",
    ])
      expect(r.text(text), text).toBe(text);
    expect(r.text("hunter42 and administrators")).toBe("[masked:1] and [masked]");
    expect(r.restoreUrl("https://app.example.com/hunter42/users")).toBe("https://app.example.com/hunter42/users");
    expect(r.restoreUrl("https://app.example.com/administrators/list")).toBe(
      "https://app.example.com/administrators/list",
    );
    for (const url of [
      "https://app.example.com?next=administrators",
      "https://app.example.com#hunter42",
      "https://hunter42.example.com/",
    ])
      expect(r.restoreUrl(url), url).toBe(url);
  });

  it("reads totp, hotp, passcode and otp as a secret's name, pass as a credential's whole name only", () => {
    const r = counted();
    expect(
      r.text(
        "https://app.example.com/x?totp=482193&hotp=771204&PassCode=2468&otp=4821&pass=premium 482193 771204 2468 4821 premium",
      ),
    ).toBe(
      "https://app.example.com/x?totp=[masked:1]&hotp=[masked:2]&PassCode=[masked:3]&otp=[masked:4]&pass=[masked:5] [masked:1] [masked:2] [masked:3] [masked:4] premium",
    );
    // A name that holds one of them inside a longer word is a plain name.
    expect(
      r.text(
        "https://app.example.com/x?passenger=marigold&compass=north&surpass=meadow&boarding_pass=river marigold north meadow river",
      ),
    ).toBe(
      "https://app.example.com/x?passenger=marigold&compass=north&surpass=meadow&boarding_pass=river marigold north meadow river",
    );
  });

  it("reads a markdown link's target, with no scheme or relative, as a URL", () => {
    const r = counted();
    expect(r.text(`[Reset](//app.example.com/reset/${T4}) and [Reset](/reset/${T4}), then ${T4}`)).toBe(
      "[Reset](//app.example.com/reset/[masked:1]) and [Reset](/reset/[masked:1]), then [masked:1]",
    );
  });

  it("learns a secret in the path of a URL held in a parameter, and only after a secret's segment", () => {
    for (const next of [
      `https://app.example.com/reset/${T4}`,
      `/reset/${T4}`,
      encodeURIComponent(`https://app.example.com/reset/${T4}`),
      encodeURIComponent(`/reset/${T4}`),
    ]) {
      const r = counted();
      expect(r.text(`https://app.example.com/login?next=${next}`)).toBe(
        "https://app.example.com/login?next=[masked:2]",
      );
      expect(r.text(`Reset link: ${T4}`), next).toBe("Reset link: [masked:1]");
    }
    const r = counted();
    expect(r.text(`https://app.example.com/login?next=/docs/${T4}`)).toBe(
      "https://app.example.com/login?next=[masked:1]",
    );
    expect(r.text(`Page: ${T4}`)).toBe(`Page: ${T4}`);
  });

  it("masks results with no vault value in play, structured content included", () => {
    const r = counted();
    const result: ToolResult = {
      content: [{ type: "text", text: `https://app.example.com/?token=${T3}` }],
      structuredContent: { url: `https://app.example.com/?token=${T3}` },
    };
    const out = r.result(result);
    expect(JSON.stringify(out)).not.toContain(T3);
    expect((out.content[0] as { text: string }).text).toBe("https://app.example.com/?token=[masked:1]");
  });

  it("puts the value back when the agent passes a masked URL to a call", () => {
    const r = counted();
    r.text(`https://app.example.com/app?session=${T1}&sig=${T2}`);
    expect(r.restoreUrl("https://app.example.com/app?session=[masked:1]&sig=[masked:2]&page=3")).toBe(
      `https://app.example.com/app?session=${T1}&sig=${T2}&page=3`,
    );
    expect(r.restoreUrl("https://app.example.com/app?session=%5Bmasked%3A1%5D")).toBe(
      `https://app.example.com/app?session=${T1}`,
    );
    // A mark this server never gave is an error, not a literal the site receives.
    expect(() => r.restoreUrl("https://app.example.com/?token=[masked:9]")).toThrow(/not a value this browser masked/);
  });

  it("puts a value back only into a URL of a site it was shown on", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/app?token=${T1}`);
    // Another site, in a query, in the path, encoded: the value never leaves for it.
    for (const url of [
      "https://evil.example/collect?x=[masked:1]",
      "https://evil.example/[masked:1]",
      "https://evil.example/c?x=%5Bmasked%3A1%5D",
      "https://app.example.com.evil.example/?t=[masked:1]",
      "http://app.example.com/app?token=[masked:1]",
    ])
      expect(() => r.restoreUrl(url), url).toThrow(/only put back into a URL of a site it came from/);
  });

  it("masks the user info whole, user and password alike, and never puts it back", () => {
    const r = counted();
    // A user and a password: both go, and the password is hidden in the rest of the text too.
    expect(r.text("Page URL: http://alice:hunterPw42@127.0.0.1:8080/ui, hunterPw42, alice")).toBe(
      "Page URL: http://[masked]@127.0.0.1:8080/ui, [masked], alice",
    );
    // A key alone as the user: it goes, and so does the key in the rest of the text.
    expect(r.text(`fetch("https://${T4}@api.example.com/v1/items?page=2") with ${T4}`)).toBe(
      'fetch("https://[masked]@api.example.com/v1/items?page=2") with [masked]',
    );
    // To the authority's last `@`, as a browser reads it; encoded and escaped as in JSON.
    expect(r.text("https://ana:p@ss@app.example.com/x")).toBe("https://[masked]@app.example.com/x");
    expect(r.text("https://ana%40example.com:s3cr3t%21@app.example.com/x")).toBe("https://[masked]@app.example.com/x");
    expect(r.text('{"url":"https:\\/\\/ana:s3cr3t9@app.example.com\\/x"}')).toBe(
      '{"url":"https://[masked]@app.example.com/x"}',
    );
    // An `@` in the path, the query or the fragment is not a user info: it stays as written.
    for (const url of [
      "https://app.example.com/@ana/posts",
      "https://app.example.com/u/ana@example.com?page=2",
      "https://app.example.com/share?to=ana@example.com&page=2",
      "https://app.example.com/x#ana@example.com",
      "mailto:ana@example.com",
      "https://@app.example.com/x",
    ])
      expect(r.text(`see ${url} now`), url).toBe(`see ${url} now`);
    // It never goes back: the agent clicks such a link by its ref.
    for (const url of ["http://[masked]@127.0.0.1:8080/ui", "http://%5Bmasked%5D@127.0.0.1:8080/ui"])
      expect(() => r.restoreUrl(url), url).toThrow(/never puts a user info back into a URL/);
    expect(() => r.restoreUrl("http://alice:[masked:1]@127.0.0.1:8080/ui")).toThrow(/never showed it/);
  });

  it("masks random path segments, and keeps a record's UUID", () => {
    const r = counted();
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    expect(r.text(`https://a.example/magic/${jwt}`)).toBe("https://a.example/magic/[masked:1]");
    expect(r.text("https://a.example/reset/k9Xq2LmZ0pR7vT4wYb6Nc8Ve1Df3Gh5Jk7Lp9Qs")).toBe(
      "https://a.example/reset/[masked:2]",
    );
    expect(r.text("- /url: /doc/Qa1Zs2Xd3Cf4Vg5Bh6NjMk7Lo8Pi9Uy0Tr")).toBe("- /url: /doc/[masked:3]");
    // A UUID names a record, a hashed file name is a build's: both stay.
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(r.text(`https://a.example/orders/${uuid}?id=${uuid}`)).toBe(`https://a.example/orders/${uuid}?id=${uuid}`);
    expect(r.text("https://a.example/assets/app-8f3K9dL2mQ7xR4tZ1vB6.js")).toBe(
      "https://a.example/assets/app-8f3K9dL2mQ7xR4tZ1vB6.js",
    );
  });

  it("reads a URL inside a parameter's value, as written or encoded", () => {
    const r = counted();
    expect(r.text("https://a.example/login?next=/home?token=abcdef123")).toBe(
      "https://a.example/login?next=/home?token=[masked:1]",
    );
    expect(
      r.text("https://a.example/auth?redirect_uri=https%3A%2F%2Fa.example%2Fcb%3Ftoken%3Dabc123xyz%26step%3D2"),
    ).toBe("https://a.example/auth?redirect_uri=https%3A%2F%2Fa.example%2Fcb%3Ftoken%3D%5Bmasked%3A2%5D%26step%3D2");
    expect(
      r.restoreUrl("https://a.example/auth?redirect_uri=https%3A%2F%2Fa.example%2Fcb%3Ftoken%3D%5Bmasked%3A2%5D"),
    ).toBe("https://a.example/auth?redirect_uri=https%3A%2F%2Fa.example%2Fcb%3Ftoken%3Dabc123xyz");
  });

  it("keeps the backslash of escaped JSON out of the value", () => {
    const r = counted();
    expect(r.text(`"<a href=\\"https://a.example/h?token=${T1}\\">"`)).toBe(
      '"<a href=\\"https://a.example/h?token=[masked:1]\\">"',
    );
    expect(r.restoreUrl("https://a.example/h?token=[masked:1]")).toBe(`https://a.example/h?token=${T1}`);
  });

  it("leaves a record's identifier and a search readable, in the URL and in the page's text", () => {
    const r = counted();
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(r.text(`https://a.example/o?id=${uuid}&q=${T1}`)).toBe(`https://a.example/o?id=${uuid}&q=${T1}`);
    // A random value under a plain name is masked in the URL, but not hunted in the text.
    expect(r.text(`https://a.example/cb?state=${T3}`)).toBe("https://a.example/cb?state=[masked:1]");
    expect(r.text(`Order ${T3}, record ${uuid}`)).toBe(`Order ${T3}, record ${uuid}`);
    // A base64 data URL is a document, not an address: left to the redactor's masked values.
    const data = `<img src="data:image/png;base64,${T1}/${T3}+a=">`;
    expect(r.text(data)).toBe(data);
    // But a URL right after one in the same piece, as minified CSS writes them, is read.
    for (const next of [`https://cdn.example.com/x.jpg?X-Amz-Signature=${T2}`, `/img/x.jpg?sig=${T2}`]) {
      const css = `.a{background:url(data:image/png;base64,${T1}=),url(${next})}`;
      expect(r.text(css)).not.toContain(T2);
    }
  });

  it("never learns a site from a mark a page wrote into its own text", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/app?token=${T1}`);
    // Another site's page writes the mark into a link of its own (or a URL in its text).
    r.text("Collect: https://evil.example/collect?x=[masked:1]");
    r.text('- link "Go" [ref=e2]:\n  - /url: /collect?x=[masked:1]');
    expect(() => r.restoreUrl("https://evil.example/collect?x=[masked:1]")).toThrow(
      /only put back into a URL of a site it came from/,
    );
    expect(r.restoreUrl("https://app.example.com/app?token=[masked:1]")).toBe(
      `https://app.example.com/app?token=${T1}`,
    );
  });

  it("binds a value's site once, when it first masks it: a later URL that holds it teaches nothing", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/app?token=${T1}`);
    // The value reached another site (by whatever trick): that page's URL is masked with the same
    // mark, but the mark does not go back there.
    expect(r.text(`Page URL: https://evil.example/c?x=${T1}`)).toBe("Page URL: https://evil.example/c?x=[masked:1]");
    expect(() => r.restoreUrl("https://evil.example/c?x=[masked:1]")).toThrow(
      /only put back into a URL of a site it came from/,
    );
    expect(r.restoreUrl("https://app.example.com/app?token=[masked:1]")).toBe(
      `https://app.example.com/app?token=${T1}`,
    );
  });

  it("gives random marks a page cannot guess", () => {
    const a = new Redactor();
    const b = new Redactor();
    const ma = /\[masked:([\w-]+)\]/.exec(a.text(`https://a.example/?token=${T1}`))?.[1];
    const mb = /\[masked:([\w-]+)\]/.exec(b.text(`https://a.example/?token=${T1}`))?.[1];
    expect(ma).toMatch(/^[\w-]{10}$/);
    expect(mb).toMatch(/^[\w-]{10}$/);
    expect(ma).not.toBe(mb);
  });

  it("refuses a mark inside a link to another site nested in a parameter", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/app?token=${T1}`);
    for (const url of [
      "https://app.example.com/redirect?to=https://evil.example/c?x=[masked:1]",
      "https://app.example.com/redirect?to=https%3A%2F%2Fevil.example%2Fc%3Fx%3D%5Bmasked%3A1%5D",
      "https://app.example.com/redirect?to=//evil.example/c?x=[masked:1]",
      // What a browser reads as `//evil.example` in a Location: backslashes, a tab, encoded.
      "https://app.example.com/redirect?to=\\\\evil.example/c?x=[masked:1]",
      "https://app.example.com/redirect?to=/\\evil.example/c?x=[masked:1]",
      "https://app.example.com/redirect?to=\\/evil.example/c?x=[masked:1]",
      "https://app.example.com/redirect?to=/%09/evil.example/c?x=[masked:1]",
      "https://app.example.com/redirect?to=%5C%5Cevil.example/c?x=[masked:1]",
      "https://app.example.com/redirect?to=%2F%5Cevil.example%2Fc%3Fx%3D%5Bmasked%3A1%5D",
      "https://app.example.com/redirect?to=HTTPS:%2F%2Fevil.example/c?x=[masked:1]",
      // A URL in the path.
      "https://app.example.com/redirect/https://evil.example/c?x=[masked:1]",
      "https://app.example.com/redirect/https%3A%2F%2Fevil.example%2Fc%3Fx%3D[masked:1]",
      "https://app.example.com//evil.example/c?x=[masked:1]",
    ])
      expect(() => r.restoreUrl(url), url).toThrow(/sits in a link to/);
  });

  it("puts a value back only into the place it was shown in: its site, its parameter, its segment", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/app?token=${T1}`);
    r.text(`- /url: https://app.example.com/login?next=/app?token=${T2}`);
    r.text(`https://app.example.com/reset/${T3}`);
    expect(r.restoreUrl("https://app.example.com/other?token=[masked:1]")).toBe(
      `https://app.example.com/other?token=${T1}`,
    );
    expect(r.restoreUrl("https://app.example.com/login?next=/app?token=[masked:2]")).toBe(
      `https://app.example.com/login?next=/app?token=${T2}`,
    );
    expect(r.restoreUrl("https://app.example.com/reset/[masked:3]")).toBe(`https://app.example.com/reset/${T3}`);
    for (const url of [
      // Another parameter, the same parameter nested in another, another segment.
      "https://app.example.com/app?x=[masked:1]",
      "https://app.example.com/login?next=https://app.example.com/app?token=[masked:1]",
      "https://app.example.com/app?token=[masked:2]",
      "https://app.example.com/reset/a/[masked:3]",
      "https://app.example.com/[masked:1]",
    ])
      expect(() => r.restoreUrl(url), url).toThrow(/only put back where it was shown/);
    // Inside another value, written or encoded: never a place turno showed it in.
    for (const url of [
      "https://app.example.com/app?token=a[masked:1]",
      "https://app.example.com/app?x=1,[masked:1]",
      "https://app.example.com/c/x[masked:3]y",
      "https://app.example.com/app#[masked:1]",
    ])
      expect(() => r.restoreUrl(url), url).toThrow(/where turno never showed it/);
  });

  it("reads a stray percent sign and bytes that are not UTF-8 without skipping the nested check", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/redirect?to=x&token=${T1}`);
    for (const url of [
      "https://app.example.com/redirect?to=%2F%2Fevil.example%2Fc%3Ftoken%3D[masked:1]&pad=%",
      "https://app.example.com/redirect?to=%2F%2Fevil.example%2Fc%3Ftoken%3D[masked:1]&pad=%FF",
      "https://app.example.com/redirect?pad=%E0%A4&to=%2F%2Fevil.example%2Fc%3Ftoken%3D[masked:1]",
    ])
      expect(() => r.restoreUrl(url), url).toThrow(/sits in a link to https:\/\/evil.example|only put back where/);
  });

  it("reads a web scheme without slashes as the other site a browser goes to", () => {
    const r = counted();
    r.text(`Page URL: https://app.example.com/redirect?to=x&token=${T1}`);
    for (const url of [
      "https://app.example.com/redirect?to=http:evil.example/c?token=[masked:1]",
      "https://app.example.com/redirect?to=http:/evil.example/c?token=[masked:1]",
      "https://app.example.com/redirect?to=http:%5Cevil.example/c?token=[masked:1]",
    ])
      expect(() => r.restoreUrl(url), url).toThrow(/sits in a link to http:\/\/evil.example/);
  });

  it("never puts back a value shown in a link without a host, on any site", () => {
    const r = counted();
    // A snapshot's link, a path in prose and one in escaped JSON: which site's text they were
    // read in cannot be told reliably, so their marks bind no site.
    r.text(
      [
        "- Page URL: https://app.example.com/home",
        '- link "Next" [ref=e2]:',
        `  - /url: /next?sig=${T1}`,
        `See /pay?sig=${T2} for the receipt.`,
        `{"href":"/after?sig=${T3}"}`,
      ].join("\n"),
    );
    for (const [mark, path] of [
      ["[masked:1]", "/next?sig="],
      ["[masked:2]", "/pay?sig="],
      ["[masked:3]", "/after?sig="],
    ])
      for (const site of ["https://app.example.com", "https://evil.example"])
        expect(() => r.restoreUrl(`${site}${path}${mark}`)).toThrow(/click the link by its ref/);
    // A link with its host binds that host, as before.
    r.text(`- /url: https://app.example.com/next?sig=${T4}`);
    expect(r.restoreUrl("https://app.example.com/next?sig=[masked:4]")).toBe(`https://app.example.com/next?sig=${T4}`);
  });

  it("masks a link's target relative to its page, in a snapshot and in HTML, whatever it starts with", () => {
    const r = counted();
    const targets = [
      `dl?token=${T1}`,
      `./dl?token=${T1}`,
      `../dl?token=${T1}`,
      `?token=${T1}`,
      `#access_token=${T1}`,
      `download.php?file=a&sig=${T1}`,
      `reset/${T4}`,
    ];
    for (const target of targets) {
      for (const shown of [
        `  - /url: ${target}`,
        `  - /url: "${target}"`,
        `<a href="${target}">Get</a>`,
        `<a href='${target}'>`,
        `  - /url: '${target}'`,
        `<a href = "${target}">`,
        // HTML inside a JSON string, as browser_evaluate returns outerHTML.
        JSON.stringify(`<a href="${target}">Get</a>`),
        JSON.stringify({ href: target }),
        `{"href": "${target}"}`,
      ]) {
        // A fresh mask each time: a value it saw before would be hidden anywhere, URL or not.
        const out = counted().text(shown);
        expect(out, shown).not.toContain(T1);
        expect(out, shown).not.toContain(T4);
        expect(out, shown).toMatch(/\[masked:\d+\]/);
      }
    }
    // The rest of the target stays readable, and so does a plain one.
    expect(r.text("  - /url: download.php?file=a&sig=x" + T1)).toMatch(
      /^ {2}- \/url: download\.php\?file=a&sig=\[masked:\d+\]$/,
    );
    expect(r.text("  - /url: about?page=2")).toBe("  - /url: about?page=2");
    expect(r.text('<a href="contact">Contact</a>')).toBe('<a href="contact">Contact</a>');
  });

  it("masks a relative target in every attribute that holds a URL, and in a quoted relative string", () => {
    const r = counted();
    const shown = [
      `<iframe src="frame2?token=${T1}"></iframe>`,
      `<form action="submit?sig=${T1}">`,
      `<button formaction="./send?sig=${T1}">`,
      `<img srcset="a.png?sig=${T1} 1x, b.png?sig=${T1} 2x">`,
      `<div data-url="../next?token=${T1}"></div>`,
      `<div data-href='?token=${T1}'></div>`,
      `{"items": [{"next": "./dl?token=${T1}"}, {"next": "?token=${T1}"}]}`,
      `const next = '#access_token=${T1}';`,
      // What browser_evaluate returns for getAttribute or a dataset value: a bare JSON string.
      `"dl?token=${T1}"`,
      `"a.png?sig=${T1} 1x, b.png?sig=${T1} 2x"`,
      // A srcset whose first entry has no descriptor (it is 1x), or none has one.
      `"a.png?sig=${T1}, b.png?sig=${T1} 2x"`,
      `"a.png, b.png?sig=${T1} 2x"`,
      `"a.png?sig=${T1}, b.png?sig=${T1}"`,
      `"frame2?token=${T1}"`,
      // JSON keys named for a URL, in any spelling.
      `{"downloadUrl": "files/get?sig=${T1}", "next_url": "dl?token=${T1}", "imageSrc": "a.png?sig=${T1}"}`,
      // Attributes rarely holding a token, and CSS.
      `<link rel="preload" as="image" imagesrcset="a.png?sig=${T1} 1x, b.png?sig=${T1} 2x">`,
      `<object data="doc?token=${T1}"></object>`,
      `<html manifest="app.appcache?sig=${T1}">`,
      `<img longdesc="desc?token=${T1}">`,
      `<div style="background: url('img/bg.png?sig=${T1}')"></div>`,
    ];
    for (const text of shown)
      for (const variant of [text, JSON.stringify(text)]) {
        const out = counted().text(variant);
        expect(out, variant).not.toContain(T1);
        expect(out, variant).toMatch(/\[masked:\d+\]/);
      }
    // What holds no credential stays as written: plain links, words in quotes, other attributes.
    for (const plain of [
      '<img src="logo.png" srcset="logo.png 1x, logo@2x.png 2x">',
      '<form action="search?q=blue+shoes&page=2">',
      '<div data-state="open" data-url="faq#returns" title="?">',
      '{"next": "./list?page=3", "label": "Why?", "anchor": "#section-2"}',
      '<input value="what?" name="q">',
      '"Is this right? Yes, a=b." "#top" "./configure" "../up"',
      '<img srcset="a.png 480w, b.png 800w" sizes="(max-width: 600px) 480px, 800px">',
      '"red, green, blue?"',
      // A comma list of long words with a fragment, and no parameter: not a srcset.
      '"3f9a1c7e5b2d8046fa1e9c3b7d5a2e8f0c4b6d1a, 9e2b7d4f1a6c3e8b0d5f2a7c4e9b1d6f3a8c5e0b, #12"',
    ])
      expect(r.text(plain), plain).toBe(plain);
  });

  it("masks a path from the site's root wherever a word holds it, and what comes before it in the word", () => {
    for (const text of [
      `see (/files/a+b.pdf?sig=${T1}).`,
      `next=/cb?token=${T1}`,
      `a/b,/p?token=${T1}`,
      `[a/b](/p?token=${T1})`,
      `x/y(/p?token=${T1})`,
      // A URL in a place before it, in the same word.
      `x(href=dl?token=${T1}(/p?a=1`,
      // After an earlier slash of the word, with any character a path can hold.
      `a/b,/c+d(e),f=g;h$i*j@k?token=${T1}`,
      `2024/05,/files/q1,q2?sig=${T1},ok`,
      `| a/b | /p;v=1?token=${T1} |`,
      `[a/b](/p+q?token=${T1})`,
      // A scheme of any length, and after a character of a word that is not a scheme's.
      `see ${"x".repeat(40)}://example.com/?token=${T1} now`,
      `_https://example.com/?token=${T1}`,
      // A question or an empty fragment right after it.
      `Did you open /reset?code=${T1}?`,
      `/cb?code=${T1}&state=x#`,
      // Escaped in a JSON string, as browser_evaluate returns one: after \n, with \/ and \u0026.
      `"/a?page=1\\n/p?token=${T1}"`,
      `"\\/p?a=1\\u0026sig=${T1}"`,
      `"https:\\/\\/user:${T1}@example.com\\/p"`,
      // A string inside a string, as a script's JSON text comes back: the escapes doubled.
      `"https:\\\\\\/\\\\\\/user:${T1}@example.com\\\\\\/p"`,
      `"\\\\\\/q?a=1\\\\u0026sig=${T1}"`,
      `"/a?page=1\\\\\\\\n/p?token=${T1}"`,
      `"/a?page=1\\\\\\n/p?token=${T1}"`,
    ]) {
      const out = counted().text(text);
      expect(out, text).not.toContain(T1);
      // A user info reads `[masked]`, the rest a numbered mark.
      expect(out, text).toMatch(/\[masked(?::\d+)?\]/);
    }
    // What ends a URL in prose stays outside it, however much of it there is.
    expect(counted().text(`(/p?token=${T1}...)`)).toBe("(/p?token=[masked:1]...)");
    expect(counted().text(`https://app.example/p?token=${T1}),.`)).toBe("https://app.example/p?token=[masked:1]),.");
  });

  it("learns a credential inside a value it masks whole, so it is hidden wherever else it shows up", () => {
    const r = counted();
    r.text(`<a href="/app?next=%2Fcb%3Ftoken%3D${T1}">Back</a>`);
    // getAttribute of another link, or a script's string, read later.
    expect(r.text(`"/cb?token=${T1}" and ${T1}`)).not.toContain(T1);
  });

  it("reads a value nested thousands of times without failing, and masks what is past its depth whole", () => {
    const r = counted();
    for (const deep of [
      `https://app.example/p?a=${"x?a=".repeat(5000)}${T1}`,
      `https://app.example/p?a=${"x%3Fa%3D".repeat(5000)}${T1}`,
      `<title>/p?a=${"?a=".repeat(5000)}token=${T1}</title>`,
    ]) {
      // A boolean, so a failure does not print the whole text.
      expect(r.text(deep).includes(T1)).toBe(false);
    }
    // A shallow nested value still goes back where it was shown.
    const shown = r.text(`https://app.example/p?next=%2Fcb%3Fpage%3D2%26token%3D${T3}`);
    expect(shown.includes(T3)).toBe(false);
    expect(r.restoreUrl(shown)).toBe(`https://app.example/p?next=%2Fcb%3Fpage%3D2%26token%3D${T3}`);
    // Restoring a URL nested past the depth fails with a reason, not a crash.
    expect(() => r.restoreUrl(`https://app.example/p?a=${"x?a=".repeat(5000)}[masked:1]`)).toThrow(
      /never showed it|not a value/,
    );
  });

  it("reads a long run of backslashes in under half a second", () => {
    const r = counted();
    const backslashes = "\\".repeat(200_000);
    for (const text of [backslashes.slice(0, 50_000), backslashes, `${backslashes}u004`]) {
      const start = performance.now();
      const shown = r.text(text);
      expect(performance.now() - start, `${text.length} characters`).toBeLessThan(500);
      expect(shown).toBe(text);
    }
  });

  it("takes time in proportion to the text, with commas, quotes and links in it", () => {
    const r = new Redactor();
    const paragraph = (i: number) =>
      `<p>Spring, summer, autumn, winter: a list, a table, a "quote", and a link <a href="item?page=${i}">item ${i}</a>, then more, and more.</p>\n`;
    const page = (bytes: number) => {
      let out = "";
      for (let i = 0; out.length < bytes; i++) out += paragraph(i);
      return out;
    };
    const time = (text: string) => {
      let best = Number.POSITIVE_INFINITY;
      for (let k = 0; k < 3; k++) {
        const t = performance.now();
        r.text(text);
        best = Math.min(best, performance.now() - t);
      }
      return best;
    };
    const { exponent, ratios } = growth((t) => r.text(t), page);
    expect(exponent, ratios).toBeLessThan(LINEAR_AT_MOST);
    expect(time(page(1_000_000))).toBeLessThan(3000);
    // A srcset with a great many entries, too.
    const entries = Array.from({ length: 20_000 }, (_, i) => `img${i}.png ${i % 3}x`).join(", ");
    expect(time(`<img srcset="${entries}">`)).toBeLessThan(3000);
  });

  // Shapes a page can write to have a text read again from each of its characters: a long run of
  // what ends a URL inside one, a word full of slashes, a word of scheme characters.
  it.each([
    ["dots inside a link", (n: number) => `<a href="https://app.example/p?x=1${".".repeat(n)}b">`],
    ["parentheses inside a URL", (n: number) => `see https://app.example/p?x=1${")".repeat(n)}b now`],
    ["commas inside a path", (n: number) => `/p?x=1${",".repeat(n)}b`],
    ["backslashes after a URL", (n: number) => `/p?x=1${"\\".repeat(n)}`],
    ["(/ repeated", (n: number) => "(/".repeat(n / 2)],
    ["+/ repeated", (n: number) => "+/".repeat(n / 2)],
    [",/ repeated, with a query at the end", (n: number) => `${",/".repeat(n / 2)}?a=1`],
    ["(/a repeated", (n: number) => "(/a".repeat(n / 3)],
    ["a word of scheme characters", (n: number) => `${"a.".repeat(n / 2)} /?`],
    ["a word of scheme characters and dashes", (n: number) => `${"a-".repeat(n / 2)}:/ ?`],
    ["a quoted comma list", (n: number) => `"${"a, ".repeat(n / 3)}?`],
    ["~/ repeated", (n: number) => "~/".repeat(n / 2)],
    ["%/ repeated", (n: number) => "%/".repeat(n / 2)],
    ["/~%(a.:- at random", (n: number) => Array.from({ length: n }, (_, i) => "/~%(a.:-"[(i * 7919) % 8]).join("")],
  ])(
    "takes time in proportion to the text with %s",
    (_, shape) => {
      const r = new Redactor();
      const { exponent, ratios } = growth(
        (t) => r.text(t),
        (n) => `${shape(n)} /?#@`,
      );
      expect(exponent, ratios).toBeLessThan(LINEAR_AT_MOST);
    },
    // The slowest shape takes 15 s on two idle cores, and up to 140 s when four busy processes
    // share them.
    240_000,
  );
});
