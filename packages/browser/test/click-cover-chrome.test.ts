import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** What counts as covering a click's target, on a real Google Chrome through the server dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();
const CLICKED = `onclick="document.title='clicked'"`;
// A floating label over its own field, as many sign-up forms draw it.
const LABEL = `<div style="position:relative;width:240px"><input id="go" ${CLICKED} style="height:48px;width:240px">
<label for="go" style="position:absolute;inset:0;padding:14px;background:#fff">Email</label></div>`;
// An unrelated overlay, and one a form draws over its button.
const OVERLAY = `<button id="go" ${CLICKED}>Continue</button>
<div role="dialog" aria-label="Notice" style="position:absolute;inset:0;background:#fff">Notice</div>`;
const AFTER = `<style>form::after{content:"";position:absolute;inset:0}</style>
<form style="position:relative"><button id="go" type="button" ${CLICKED}>Continue</button></form>`;
// The field's own label with something else to click at its middle: a link, a field it wraps.
const OWN = `<div style="position:relative;width:240px"><input id="go" ${CLICKED} style="height:48px;width:240px">
<label for="go" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:#fff"`;
const LINKED = `${OWN}><a href="#terms">terms</a></label></div>`;
const WRAPPED = `${OWN}><input id="other" style="width:120px"></label></div>`;
// A sticky site header, and a button the page scrolled under it.
const HEADER = `<header style="position:sticky;top:0;height:120px;background:#eee">Site</header>
<div style="height:600px"></div><button id="go" ${CLICKED}>Continue</button><div style="height:2000px"></div>
<script>scrollTo(0, document.getElementById("go").offsetTop - 40)</script>`;
// A modal's backdrop over the whole view of a page scrolled down, which titles itself on a scroll.
const BACKDROP = `<div style="height:600px"></div><button id="go" ${CLICKED}>Continue</button><div style="height:2000px"></div>
<div style="position:fixed;inset:0;background:#0008"></div><script>scrollTo(0, 300); onload = () =>
requestAnimationFrame(() => requestAnimationFrame(() => (onscroll = () => (document.title = "scrolled"))))</script>`;
// A fixed side panel over a button in a scrolled box of a scrolled page, clear of the view's middle.
const BUTTON = `<button id="go" ${CLICKED}>Continue</button>`;
const side = (
  button: string,
) => `<div style="height:600px"></div><div id="box" style="height:200px;overflow:auto;margin-left:60%">
<div style="height:100px"></div>${button}<div style="height:400px"></div></div>
<div style="height:2000px"></div><aside style="position:fixed;top:0;right:0;width:45%;height:100%">Panel</aside>
<script>scrollTo(0, 300); box.scrollTop = 50</script>`;
// A label whose own script keeps the click.
const KEPT = `${OWN} onclick="event.preventDefault(); document.title='panel'">Email</label></div>`;
// The floating label under a sticky header, the page scrolled to put the field below it.
const UNDER = `<header style="position:sticky;top:0;z-index:1;height:120px;background:#eee">Site</header>
<div style="height:600px"></div>${LABEL}<div style="height:2000px"></div>
<script>scrollTo(0, go.getBoundingClientRect().top + scrollY - 40); document.body.dataset.y = scrollY</script>`;
// A field whose own click handler clicks a link by script.
const SCRIPTED = `${LABEL.replace(CLICKED, `onclick="document.title='clicked'; hash.click()"`)}<a id="hash" href="#done">Done</a>`;
// A form-associated custom element under its own label.
const CUSTOM = `<script>customElements.define("x-field", class extends HTMLElement { static formAssociated = true })</script>
${LABEL.replace(/<input id="go" (.*?)>/, '<x-field id="go" $1></x-field>').replace("height:48px", "display:block;height:48px")}`;
// The floating label and its field inside a shadow root.
const SHADOW = `<div><template shadowrootmode="open">${LABEL}</template></div>`;

describe.skipIf(reason !== undefined)(reason ? `click covers (skipped: ${reason})` : "click covers", () => {
  it.each(["off", "on"])(
    "clicks through a field's own label and below a sticky header with fast actions %s",
    async (mode) => {
      const sb = sandbox();
      const pages = await htmlPages();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          bin,
          "--headless",
          "--fast-actions",
          mode,
          "--timeout-action",
          "1500",
          "--user-data-dir",
          join(sb.home, "profile"),
        ],
        env: sb.env as Record<string, string>,
        cwd: sb.home,
        stderr: "pipe",
      });
      const client = new Client({ name: "click-cover", version: "0.0.0" });
      onTestFinished(async () => {
        await client.close();
        await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
        sb.cleanup();
      });
      await client.connect(transport);
      const text = (res: unknown) => (res as { content: { text?: string }[] }).content[0]?.text ?? "";
      const evaluate = async (fn: string) =>
        /"(.*)"/.exec(text(await client.callTool({ name: "browser_evaluate", arguments: { function: fn } })))?.[1] ??
        "";
      let took = 0;
      // The call's first word or code (+ "once": do not click again, "gone": it went away), title, hash, focus.
      const click = async (html: string, args: Record<string, unknown> = {}, tool = "browser_click") => {
        await client.callTool({ name: "browser_navigate", arguments: { url: pages.url(html) } });
        const start = Date.now();
        const res = text(await client.callTool({ name: tool, arguments: { target: "#go", ...args } }));
        took = Date.now() - start;
        const once = /do not click/.test(res) ? " once" : /went away/.test(res) ? " gone" : "";
        const page = await evaluate("() => `${document.title}${location.hash} ${document.activeElement.id}`");
        return `${/ELEMENT_\w+|Clicked|Pressed/.exec(res)?.[0] ?? "ran"}${once} ${page}`.trim();
      };
      // A button under its own label, in a form that posts to a page titled "sent".
      const posting = `<form method="post" action="${pages.url("<title>sent</title>")}"><div style="position:relative">
<button id="go">Pay</button><label for="go" style="position:absolute;inset:0;background:#fff">Pay</label></div></form>`;
      // The same, posting to an address that answers 204: the page stays.
      const empty = posting.replace(/action="[^"]*"/, 'action="/nothing"');
      const seen: string[] = [];
      const fields = [LABEL, OVERLAY, AFTER, LINKED, WRAPPED, KEPT, posting, empty, SHADOW, UNDER, SCRIPTED, CUSTOM];
      for (const html of [...fields, HEADER, BACKDROP]) seen.push(await click(html));
      expect(seen).toEqual([
        "Clicked clicked go",
        ...Array(4).fill("ELEMENT_COVERED"),
        "Pressed panel",
        expect.stringMatching(/^(Clicked|Pressed) once sent/),
        expect.stringMatching(/^Clicked once/),
        "Clicked clicked",
        "Clicked clicked go",
        "Clicked clicked#done go",
        expect.stringMatching(/^Clicked clicked/),
        "ran clicked go",
        "ELEMENT_COVERED",
      ]);
      // A refusal beside the panel puts the page and the box back, for a button in a shadow root too.
      for (const button of [BUTTON, `<div><template shadowrootmode="open">${BUTTON}</template></div>`]) {
        expect(await click(side(button))).toBe("ELEMENT_COVERED");
        expect(await evaluate("() => `${scrollY} ${box.scrollTop}`")).toBe("300 50");
      }
      // Refused at once, as on main: a right click on a field under its own label, and a hover on it
      // under a sticky header too, which leaves the page where it was.
      expect([await click(LABEL, { button: "right" }), took < 1_200]).toEqual(["ELEMENT_COVERED", true]);
      expect([await click(UNDER, {}, "browser_hover"), took < 1_200]).toEqual(["ELEMENT_COVERED", true]);
      expect(await evaluate("() => `${scrollY} ${document.body.dataset.y}`")).toMatch(/^([1-9]\d*) \1$/);
      // The same page, which puts its scroll back as it moves: turno's press lands on the header, unseen.
      const pin = `<script>onscroll = onmousemove = () => scrollTo(0, document.body.dataset.y);
document.onpointerup = document.onmousedown = document.onclick = (e) => (document.title = e.type)</script>`;
      expect(await click(`${UNDER}${pin}`)).toBe("ELEMENT_COVERED");
      // A double click whose first click moves the field: the second lands beside it and is cancelled.
      const shifts = LABEL.replace(CLICKED, `onclick="document.title='clicked'; parentNode.style.marginTop = '200px'"`);
      expect(await click(shifts, { doubleClick: true })).toBe("Pressed clicked go");
      // A label whose click removes the target's frame.
      const remove = pages.url(LABEL.replace("<label ", `<label onclick="frameElement.remove()" `));
      const inFrame = { target: "iframe >> internal:control=enter-frame >> #go" };
      expect(await click(`<iframe src="${remove}"></iframe>`, inFrame)).toBe("Pressed gone");
      // In a frame, a sticky header gets no early scroll: the call is refused.
      const framed = `<iframe src="${pages.url(HEADER)}" style="width:600px;height:400px"></iframe>`;
      expect(await click(framed, inFrame)).toBe("ELEMENT_COVERED");
    },
    60_000,
  );
});
