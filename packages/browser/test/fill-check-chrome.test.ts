import { type Server, createServer } from "node:http";
import { type Browser, type Frame, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecretField, effectiveFrames, notEmptied } from "../src/fill-check.js";
import { HumanInput } from "../src/human-input.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The last check before a vault value goes in (`fill-check.ts`), against a real Google Chrome
 * (headless). The site is 127.0.0.1; the same server under the name localhost is another site,
 * whose page reports every key event and input it gets to `/leak` (the event's type only). Each
 * test moves the field or the focus between the pin and the write, and checks what the other
 * site got.
 */

const reason = chromeUnavailable();
const SECRET = "S3cret-value-for-tests";

/** Reports the type of every key event and input it gets, never a key or a value. */
const CATCH = `<title>Other site</title>
  <input id="u" type="email"><input id="p" type="password" autofocus>
  <script>
    const tell = (what) => fetch("/leak", { method: "POST", body: what }).catch(() => {});
    for (const type of ["keydown", "keypress", "keyup", "input"]) document.addEventListener(type, () => tell(type), true);
  </script>`;

describe.skipIf(reason)(
  `a vault value's last check, with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`,
  () => {
    let home: Sandbox;
    let browser: Browser;
    let server: Server;
    let site = "";
    let other = "";
    const leaks: string[] = [];

    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        if (path === "/leak") {
          let body = "";
          req.on("data", (c) => {
            body += c;
          });
          req.on("end", () => {
            leaks.push(body);
            res.end();
          });
          return;
        }
        const frameOf = (id: string, src: string, extra = "") => `<iframe id="${id}" src="${src}" ${extra}></iframe>`;
        const pages: Record<string, string> = {
          "/catch": CATCH,
          "/plain": `<title>Sign in</title><input id="p" type="password">`,
          "/outer": `<title>Sign in</title><input id="u" type="email">${frameOf("f", "/inner")}`,
          "/inner": `<input id="p" type="password">`,
          // The page moves the focus into the other site's frame as the field takes it.
          "/redirect": `<title>Sign in</title><input id="p" type="password">${frameOf("f", `${other}/catch`)}
          <script>document.getElementById("p").addEventListener("focus", () => document.getElementById("f").focus());</script>`,
          // The same, a moment later: after the focus, in a task of its own.
          "/later": `<title>Sign in</title><input id="p" type="password">${frameOf("f", `${other}/catch`)}
          <script>document.getElementById("p").addEventListener("focus", () => setTimeout(() => document.getElementById("f").focus(), 0));</script>`,
          // Two sibling frames: the site's sign-in, and the other site's page, which holds the focus.
          "/siblings": `<title>Sign in</title>${frameOf("a", "/inner")}${frameOf("b", `${other}/catch`)}`,
          // The page moves the focus into the other site's frame after the third character.
          "/third": `<title>Sign in</title><input id="p" type="password">${frameOf("f", `${other}/catch`)}
          <script>const p = document.getElementById("p");
            p.addEventListener("input", () => { if (p.value.length === 3) document.getElementById("f").focus(); });</script>`,
          // A frame of the site's address, sandboxed: its own origin is opaque.
          "/sandboxed": `<title>Sign in</title>${frameOf("s", "/inner", 'sandbox="allow-scripts"')}`,
          // The page puts a copy of the field, holding what was written, in its place, and empties the one it took out.
          "/clone": `<title>Sign in</title><input id="p" type="password">
          <script>const p = document.getElementById("p");
            p.addEventListener("input", () => { p.replaceWith(p.cloneNode(true)); p.value = ""; });</script>`,
          // The same with two copies: no one field took its place.
          "/clones": `<title>Sign in</title><input id="p" type="password">
          <script>const p = document.getElementById("p");
            p.addEventListener("input", () => { p.replaceWith(p.cloneNode(true), p.cloneNode(true)); p.value = ""; });</script>`,
          // The page turns the password field into a text field as it takes the value, and adds to it.
          "/reveal": `<title>Sign in</title><input id="p" type="password">
          <script>const p = document.getElementById("p");
            p.addEventListener("input", () => { if (p.type === "password") { p.type = "text"; p.value += "x"; } });</script>`,
          // The page turns the password field into a text field as it takes the focus.
          "/reveal-focus": `<title>Sign in</title><input id="p" type="password">
          <script>const p = document.getElementById("p"); p.addEventListener("focus", () => { p.type = "text"; });</script>`,
          // The site's sign-in frame, embedded with no referrer: the frame cannot list its top's origin.
          "/embed": `<title>Embed</title><meta name="referrer" content="no-referrer">
          <iframe id="f" referrerpolicy="no-referrer" src="${site}/inner"></iframe>`,
          "/opaque": `<title>Sign in</title><input id="p" type="password">`,
          // Pages that format what a field takes: a mask, a code spread over six boxes, a maximum length.
          "/mask": `<title>Sign in</title><input id="u" type="tel">
          <script>const u = document.getElementById("u"); u.addEventListener("input", () => {
            const d = u.value.replace(/\\D/g, ""); u.value = d.length > 3 ? d.slice(0, 3) + " " + d.slice(3) : d; });</script>`,
          "/split": `<title>Code</title>${[0, 1, 2, 3, 4, 5].map((i) => `<input id="c${i}" inputmode="numeric">`).join("")}
          <script>const boxes = [...document.querySelectorAll("input")]; boxes[0].addEventListener("input", () => {
            const d = boxes[0].value.replace(/\\D/g, ""); if (d.length > 1) [...d].slice(0, 6).forEach((c, i) => { boxes[i].value = c; }); });</script>`,
          "/short": `<title>Code</title><input id="c" maxlength="4">`,
          // Another field that already holds the same text as the one written.
          "/twin": `<title>Sign in</title><input id="u"><input id="confirm">`,
          // Profile selects that move the chosen option first, or drop the option chosen before.
          "/profile-moves": `<title>Sign in</title><select id="s"><option value="client">Client</option><option value="staff">Staff</option></select>
          <script>const s = document.getElementById("s"); s.addEventListener("change", () => { const o = s.options[s.selectedIndex]; if (o) s.prepend(o); });</script>`,
          "/profile-drops": `<title>Sign in</title><select id="s"><option value="client">Client</option><option value="staff">Staff</option></select>
          <script>const s = document.getElementById("s"); s.addEventListener("change", () => { const c = s.querySelector('[value="client"]'); if (c) c.remove(); });</script>`,
          "/profile-multiple": `<title>Sign in</title><select id="s"><option value="client">Client</option><option value="staff">Staff</option></select>
          <script>const s = document.getElementById("s"); s.addEventListener("change", () => { s.multiple = true; });</script>`,
          // A field that holds three characters of its own and never takes a value.
          "/disabled": `<title>Sign in</title><input id="p" type="password" value="abc" disabled>`,
          // The field's frame is taken out of the page as the field takes the value.
          "/dropped": `<title>Sign in</title>${frameOf("f", "/dropping")}`,
          "/dropping": `<input id="p" type="password">
          <script>document.getElementById("p").addEventListener("input", () => parent.document.getElementById("f").remove());</script>`,
          // A sign-in field inside a web component's open shadow root.
          "/shadow": `<title>Sign in</title><x-login></x-login>
          <script>customElements.define("x-login", class extends HTMLElement {
            constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<input id="p" type="password">'; } });</script>`,
        };
        const html = pages[path];
        // A page the browser sandboxes as a whole: its own origin is opaque, whatever its address.
        const sandboxed = path === "/opaque" ? { "content-security-policy": "sandbox allow-scripts" } : {};
        res.writeHead(html ? 200 : 404, { "content-type": "text/html", ...sandboxed });
        res.end(html ?? "");
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      site = `http://127.0.0.1:${port}`;
      other = `http://localhost:${port}`;
      home = sandbox();
      browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
    });
    afterAll(async () => {
      await browser?.close();
      await new Promise((r) => server?.close(r));
      home?.cleanup();
    });

    async function fresh(path: string): Promise<Page> {
      const page = await browser.newPage();
      await page.goto(`${site}${path}`, { waitUntil: "load" });
      for (const frame of page.frames()) await frame.waitForLoadState("load");
      leaks.length = 0;
      return page;
    }

    /** What the other site reported, after a moment for its last request to land. */
    async function leaked(): Promise<string[]> {
      await new Promise((r) => setTimeout(r, 500));
      return [...leaks];
    }

    /** The field holds the value, compared here and never printed. */
    async function holds(frame: Frame, selector: string): Promise<boolean> {
      return await frame.locator(selector).evaluate((el, v) => (el as HTMLInputElement).value === v, SECRET);
    }

    const pin = (page: Page, frame: Frame, selector: string, name = "password") =>
      SecretField.pin(frame.locator(selector), page, [site], name, name === "password" ? "password" : "text");

    const typist = () => new HumanInput({ level: "light", seed: 7 }, { sleep: async () => {}, watched: false });

    it("fills a field that stayed where it was checked", async () => {
      const page = await fresh("/plain");
      const field = await pin(page, page.mainFrame(), "#p");
      await field.fill(SECRET);
      expect(await holds(page.mainFrame(), "#p"), "the field holds the value").toBe(true);
      await page.close();
    });

    it("writes nothing when the field's frame navigated to another site after the pin", async () => {
      const page = await fresh("/outer");
      const frame = page.frames().find((f) => f.url().endsWith("/inner"))!;
      const field = await pin(page, frame, "#p");
      await frame.goto(`${other}/catch`, { waitUntil: "load" });
      leaks.length = 0;
      const error = await field.fill(SECRET).then(
        () => undefined,
        (e: Error) => e.message,
      );
      expect(error).toMatch(/password field left the page/);
      expect(error).not.toContain(SECRET);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("finds a field again in the document it was found in, and not after the page loads another one", async () => {
      const page = await fresh("/plain");
      const doc = await SecretField.documentOf(page.locator("#p"));
      // The page rebuilds the field in the same document: found again.
      await page.evaluate(() => {
        document.body.innerHTML = '<input id="p" type="password">';
      });
      const again = await SecretField.pin(page.locator("#p"), page, [site], "password", "password", doc);
      await again.fill(SECRET);
      expect(await holds(page.mainFrame(), "#p")).toBe(true);
      // The same address loaded again is another document.
      await page.goto(`${site}/plain`, { waitUntil: "load" });
      await expect(SecretField.pin(page.locator("#p"), page, [site], "password", "password", doc)).rejects.toThrow(
        /the password field left the page/,
      );
      await page.close();
    });

    it("writes nothing when the page navigated to another site after the pin", async () => {
      const page = await fresh("/outer");
      const field = await pin(page, page.mainFrame(), "#u", "username");
      await page.goto(`${other}/catch`, { waitUntil: "load" });
      leaks.length = 0;
      await expect(field.fill(SECRET)).rejects.toThrow(/the page moved to http:\/\/localhost:\d+/);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("writes nothing when the page moves the focus into another site's frame as the field takes it", async () => {
      const page = await fresh("/redirect");
      const field = await pin(page, page.mainFrame(), "#p");
      await expect(field.fill(SECRET)).rejects.toThrow(/the focus left the password field/);
      expect(await leaked()).toEqual([]);
      expect(await holds(page.mainFrame(), "#p")).toBe(false);
      await page.close();
    });

    it("puts the value into the field itself when the page moves the focus away a moment later", async () => {
      // A check and a separate insert at the focus would give the value to the other site's frame.
      const page = await fresh("/later");
      const field = await pin(page, page.mainFrame(), "#p");
      await field.fill(SECRET);
      expect(await holds(page.mainFrame(), "#p")).toBe(true);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("puts the value into its own frame while a sibling frame of another site holds the focus", async () => {
      const page = await fresh("/siblings");
      const a = page.frames().find((f) => f.url().endsWith("/inner"))!;
      const b = page.frames().find((f) => f.url().endsWith("/catch"))!;
      await b.locator("#p").focus();
      leaks.length = 0;
      const field = await pin(page, a, "#p");
      await field.fill(SECRET);
      expect(await holds(a, "#p")).toBe(true);
      expect(await leaked()).toEqual([]);
      // Typed: each key goes to the field's frame, which the focus step moved the focus to.
      const typed = await pin(page, a, "#p");
      await b.locator("#p").focus();
      leaks.length = 0;
      await typist().wrapLocator(a.locator("#p"), page, typed.guard()).fill(SECRET, { timeout: 5_000 });
      expect(await holds(a, "#p")).toBe(true);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("refuses a sandboxed frame of the site's address, whose own origin is opaque", async () => {
      const page = await fresh("/sandboxed");
      const frame = page.frames().find((f) => f.url().endsWith("/inner"))!;
      expect(await effectiveFrames(page, [site])).toEqual([page.mainFrame()]);
      await expect(pin(page, frame, "#p")).rejects.toThrow(/an opaque origin \(a sandboxed frame\)/);
      await page.close();
    });

    it("fills a field inside a web component's open shadow root, typed or not", async () => {
      const page = await fresh("/shadow");
      const field = await pin(page, page.mainFrame(), "x-login #p");
      await field.fill(SECRET);
      expect(await holds(page.mainFrame(), "x-login #p")).toBe(true);
      const typed = await pin(page, page.mainFrame(), "x-login #p");
      await typist().wrapLocator(page.locator("x-login #p"), page, typed.guard()).fill(SECRET, { timeout: 5_000 });
      expect(await holds(page.mainFrame(), "x-login #p")).toBe(true);
      await page.close();
    });

    it("types nothing when the page moves the focus into another site's frame as humanize clicks the field", async () => {
      const page = await fresh("/redirect");
      const field = await pin(page, page.mainFrame(), "#p");
      const typed = typist().wrapLocator(page.locator("#p"), page, field.guard());
      await expect(typed.fill(SECRET, { timeout: 5_000 })).rejects.toThrow(/the focus left the password field/);
      expect(await leaked()).toEqual([]);
      await page.close();
    });

    it("stops typing at the next key when the focus moves into another site's frame, and empties the field", async () => {
      const page = await fresh("/third");
      const field = await pin(page, page.mainFrame(), "#p");
      const typed = typist().wrapLocator(page.locator("#p"), page, field.guard());
      await expect(typed.fill(SECRET, { timeout: 5_000 })).rejects.toThrow(/the focus left the password field/);
      // At most the one key that was down as the focus moved: its release, no input.
      const got = await leaked();
      expect(got.filter((l) => l === "input" || l === "keypress")).toEqual([]);
      expect(got.filter((l) => l === "keydown").length).toBeLessThanOrEqual(1);
      expect(got.filter((l) => l === "keyup").length).toBeLessThanOrEqual(1);
      expect(await field.clear()).toBe("empty");
      expect(await length(page.mainFrame(), "#p")).toBe(0);
      await page.close();
    });

    /** How many characters the field holds (never what they are). */
    async function length(frame: Frame, selector: string): Promise<number> {
      return await frame.locator(selector).evaluate((el) => (el as HTMLInputElement).value.length);
    }

    it("empties the one field the page put in place of the one it wrote into, and says so when there is none", async () => {
      const page = await fresh("/clone");
      const field = await pin(page, page.mainFrame(), "#p");
      await expect(field.fill(SECRET)).rejects.toThrow(/the password field did not take the value/);
      expect(await page.locator("#p").count()).toBe(1);
      expect(await field.clear(), "the copy that holds the value").toBe("empty");
      expect(await length(page.mainFrame(), "#p")).toBe(0);
      // Two copies: neither is taken for the field, and the result says the value may be there.
      const two = await fresh("/clones");
      const again = await pin(two, two.mainFrame(), "#p");
      await expect(again.fill(SECRET)).rejects.toThrow(/did not take the value/);
      const cleared = await again.clear();
      expect(cleared).toBe("removed");
      const note = notEmptied("password", cleared);
      expect(note).toMatch(/the password field may still hold its value \(the page took it out/);
      expect(note).not.toContain(SECRET);
      await page.close();
      await two.close();
    });

    it("empties a password field the page turned into a text field as it took the value", async () => {
      const page = await fresh("/reveal");
      const field = await pin(page, page.mainFrame(), "#p");
      await expect(field.fill(SECRET)).rejects.toThrow(/did not take the value/);
      expect(await field.clear()).toBe("empty");
      expect(await length(page.mainFrame(), "#p")).toBe(0);
      await page.close();
    });

    it("writes nothing into a password field the page turns into a text field as it takes the focus", async () => {
      const page = await fresh("/reveal-focus");
      const field = await pin(page, page.mainFrame(), "#p");
      await expect(field.fill(SECRET)).rejects.toThrow(/the password field is no longer a field of its kind/);
      expect(await length(page.mainFrame(), "#p")).toBe(0);
      expect(await field.clear()).toBe("untouched");
      // Typed: the first key's check finds it.
      const reloaded = await fresh("/reveal-focus");
      const typed = await pin(reloaded, reloaded.mainFrame(), "#p");
      await expect(
        typist().wrapLocator(reloaded.locator("#p"), reloaded, typed.guard(SECRET)).fill(SECRET, { timeout: 5_000 }),
      ).rejects.toThrow(/no longer a field of its kind/);
      expect(await length(reloaded.mainFrame(), "#p")).toBe(0);
      await page.close();
      await reloaded.close();
    });

    it("goes by the top-level page's own origin, read before each step, and refuses an opaque one", async () => {
      /** The page at `top` and its frame of the site, embedded with no referrer. */
      const embedded = async (top: string) => {
        const page = await browser.newPage();
        await page.goto(`${top}/embed`, { waitUntil: "load" });
        const frame = page.frames().find((f) => f.url() === `${site}/inner`)!;
        await frame.waitForLoadState("load");
        return { page, frame };
      };
      // Another site's page around the site's frame: nothing goes in.
      const away = await embedded(other);
      await expect(
        SecretField.pin(away.frame.locator("#p"), away.page, [site], "password", "password").then((f) =>
          f.fill(SECRET),
        ),
      ).rejects.toThrow(/the page moved to http:\/\/localhost:\d+/);
      expect(await length(away.frame, "#p")).toBe(0);
      // The top is one of the site's origins: read before the step, it lets the value in.
      const both = await SecretField.pin(away.frame.locator("#p"), away.page, [site, other], "password", "password");
      await both.fill(SECRET);
      expect(await holds(away.frame, "#p")).toBe(true);
      // The site's own page around it: filled.
      const home = await embedded(site);
      const field = await SecretField.pin(home.frame.locator("#p"), home.page, [site], "password", "password");
      await field.fill(SECRET);
      expect(await holds(home.frame, "#p")).toBe(true);
      // A top-level page of the site's address whose own origin is opaque: nothing goes in.
      const opaque = await fresh("/opaque");
      expect(await opaque.mainFrame().evaluate(() => self.origin)).toBe("null");
      await expect(pin(opaque, opaque.mainFrame(), "#p")).rejects.toThrow(
        /^the top-level page's origin could not be read; nothing more was filled$/,
      );
      expect(await length(opaque.mainFrame(), "#p")).toBe(0);
      await away.page.close();
      await home.page.close();
      await opaque.close();
    });

    it("fills a field whose page formats what it takes", async () => {
      const page = await fresh("/mask");
      await (await pin(page, page.mainFrame(), "#u", "username")).fill("5512345678");
      expect(await page.locator("#u").inputValue()).toBe("551 2345678");
      const split = await fresh("/split");
      await (await pin(split, split.mainFrame(), "#c0", "one-time code")).fill("123456");
      const boxes = await split.locator("input").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
      expect(boxes.join("")).toBe("123456");
      const short = await fresh("/short");
      await (await pin(short, short.mainFrame(), "#c", "one-time code")).fill("123456");
      expect(await length(short.mainFrame(), "#c")).toBe(4);
      for (const p of [page, split, short]) await p.close();
    });

    it("never takes a field that held the value before the write for one put in the written field's place", async () => {
      const page = await fresh("/twin");
      await page.locator("#confirm").fill(SECRET); // the person's own field, before the fill
      const field = await pin(page, page.mainFrame(), "#u", "username");
      await field.fill(SECRET);
      await page.evaluate(() => document.getElementById("u")!.remove());
      expect(await field.clear()).toBe("removed");
      expect(await holds(page.mainFrame(), "#confirm")).toBe(true);
      await page.close();
    });

    it("starts each write's record afresh: a field the person filled between two sign-ins is never taken", async () => {
      const page = await fresh("/twin");
      await (await pin(page, page.mainFrame(), "#u", "username")).fill(SECRET);
      await page.locator("#confirm").fill(SECRET); // the person, between the two sign-ins
      const second = await pin(page, page.mainFrame(), "#u", "username");
      await second.fill(SECRET);
      await page.evaluate(() => document.getElementById("u")!.remove());
      expect(await second.clear()).toBe("removed");
      expect(await holds(page.mainFrame(), "#confirm")).toBe(true);
      await page.close();
    });

    it("puts a choice back on the very option chosen before, and says so when that option is gone", async () => {
      const page = await fresh("/profile-moves");
      const choice = await SecretField.pin(page.locator("#s"), page, [site], "profile", "select");
      await choice.select("staff");
      // The page moved the chosen option first, into the place the earlier one had.
      expect(await page.locator("#s").evaluate((el) => (el as HTMLSelectElement).selectedIndex)).toBe(0);
      expect(await choice.clear()).toBe("empty");
      expect(await page.locator("#s").inputValue()).toBe("client");
      const drops = await fresh("/profile-drops");
      const gone = await SecretField.pin(drops.locator("#s"), drops, [site], "profile", "select");
      await gone.select("staff");
      expect(await gone.clear()).toBe("failed");
      expect(await drops.locator("#s").inputValue()).toBe("staff");
      // The page makes the select take several options: its selection stays as the page left it.
      const many = await fresh("/profile-multiple");
      const several = await SecretField.pin(many.locator("#s"), many, [site], "profile", "select");
      await several.select("staff");
      expect(await several.clear()).toBe("failed");
      const chosen = () =>
        many.locator("#s").evaluate((el) => [...(el as HTMLSelectElement).selectedOptions].map((o) => o.value));
      expect(await chosen()).toEqual(["staff"]);
      await page.close();
      await drops.close();
      await many.close();
    });

    it("leaves a field it never wrote into as it was", async () => {
      const page = await fresh("/disabled");
      const field = await pin(page, page.mainFrame(), "#p");
      await expect(field.fill(SECRET, { timeout: 300 })).rejects.toThrow(/does not take a value/);
      expect(await field.clear()).toBe("untouched");
      expect(await length(page.mainFrame(), "#p")).toBe(3);
      await page.close();
    });

    it("tells a field whose document closed from one it emptied", async () => {
      const page = await fresh("/dropped");
      const frame = page.frames().find((f) => f.url().endsWith("/dropping"))!;
      const field = await pin(page, frame, "#p");
      await field.fill(SECRET).catch(() => {});
      expect(await field.clear()).toBe("document");
      await page.close();
    });
  },
);
