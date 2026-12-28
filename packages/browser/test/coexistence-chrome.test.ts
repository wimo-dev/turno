import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromeUnavailable } from "./helpers/chrome.js";
import { session, second } from "./helpers/coexistence.js";
import { htmlPages } from "./helpers/html-pages.js";
import { xvfbMissing } from "./helpers/xvfb.js";

const reason = chromeUnavailable() ?? xvfbMissing();
let url: string;
let other: string;
beforeAll(async () => {
  if (reason) return;
  const pages = await htmlPages();
  url = pages.url(`<title>Work</title><h1>Ready</h1><input id="field">
<button id="popup" onclick="window.open('about:blank')">Open</button>
<input id="upload" type="file"><button id="dialog" onclick="confirm('Continue?')">Ask</button>`);
  other = pages.url("<title>Other</title>");
  return () => pages.close();
});
const stable = { visible: "visible", minimized: false, foreign: [] };

for (const mode of ["own", "attach"] as const) {
  describe.skipIf(!!reason)(`${mode} headed coexistence${reason ? " " + reason : ""}`, () => {
    let close: () => Promise<void>;
    afterAll(async () => {
      await close?.();
    });
    const checks = new Map<string, { visible: string; foreground: number }>();
    const extraVisibility = new Map<string, string>();
    let requested: boolean;
    let grouped: boolean;
    let hidden: unknown;
    const actions: [string, Record<string, unknown>][] = [
      ["navigate", {}],
      ["fill_form", { fields: [{ name: "Field", type: "textbox", target: "#field", value: "hello" }] }],
      ["type", { target: "#field", text: "world" }],
      ["press_key", { key: "End" }],
      [
        "batch",
        {
          actions: [
            { tool: "browser_type", arguments: { target: "#field", text: "more" } },
            { tool: "browser_press_key", arguments: { key: "Home" } },
          ],
        },
      ],
      ["take_screenshot", {}],
      ["snapshot", {}],
      ["read", {}],
      ["evaluate", { function: "() => document.title" }],
      ["wait_for", { text: "Ready" }],
      ["click", { target: "#upload" }],
      ["file_upload", { paths: [] }],
      ["click", { target: "#dialog" }],
      ["handle_dialog", { accept: true }],
      ["click", { target: "#popup" }],
      ["tabs", { action: "new" }],
    ];
    const label = (name: string, args: Record<string, unknown>) =>
      [name, args.target ?? args.action].filter(Boolean).join(" ");
    beforeAll(async () => {
      const s = await session(mode, (fn) => {
        close = fn;
      });
      await s.ok("browser_navigate", { url });
      const { context, record } = s;

      const work = context.pages().find((p) => p.url() === new URL(url).href)!;
      const person =
        mode === "attach" ? context.pages().find((p) => p.url().startsWith("data:"))! : await context.newPage();
      const observer = await record.observe(person);
      const startup = await observer.state();
      expect(startup).toMatchObject({ foreign: [], minimized: false });
      checks.set("startup", { foreground: record.events.foreground, ...startup });
      const select: [string, Record<string, unknown>] = [
        "tabs",
        { action: "select", index: context.pages().indexOf(work) },
      ];
      // A separate window models another foreground app without using the system input devices.
      const extra =
        mode === "own"
          ? await (async () => {
              const opened = context.waitForEvent("page");
              await observer.cdp.send("Target.createTarget", { url: "about:blank", newWindow: true });
              return record.observe(await opened);
            })()
          : undefined;
      for (const [name, args] of [...actions, select]) {
        await observer.focus();
        await extra?.focus();
        const count = context.pages().length;
        const callArgs = name === "navigate" || args.action === "new" ? { ...args, url } : args;
        const text = await s.ok("browser_" + name, callArgs);
        if (name === "click" && args.target === "#popup")
          expect(context.pages().length, text.slice(0, 100)).toBeGreaterThan(count);
        // A known visibility failure must never hide a foreign activation or minimization.
        const state = await observer.state();
        expect(state).toMatchObject({ foreign: [], minimized: false });
        if (extra) {
          const secondWindow = await extra.state();
          expect(secondWindow).toMatchObject({ foreign: [], minimized: false });
          extraVisibility.set(label(name, args), secondWindow.visible);
        }
        checks.set(label(name, args), { ...state, foreground: record.events.foreground });
      }
      if (mode === "attach") {
        const agent = await record.observe(work);
        await observer.focus();
        expect(await agent.visible()).toBe("hidden");
        const result = await s.call("browser_type", { target: "#field", text: "hidden" });
        requested =
          !result.error && /^### Person step still open\nStep s\w+ \(browser_request_human\)/.test(result.text);
        if (!requested) expect(result.error).toBe(false);
        hidden = await observer.state();
        // The target list has no group IDs. Read the browser's tab search model after the last action.
        const search = await context.newCDPSession(await context.newPage());
        await search.send("Page.navigate", { url: "chrome://tab-search.top-chrome/" });
        const groups = await vi.waitFor(
          async () => {
            const { result } = await search.send("Runtime.evaluate", {
              expression: `document.querySelector("tab-search-app")?.shadowRoot.querySelector("tab-search-page")?.openTabs_?.map(({tab,tabGroup})=>({
              title:tab.title,group:tabGroup ? String(tab.groupId.high)+":"+String(tab.groupId.low) : null
            }))`,
              returnByValue: true,
            });
            const tabs = result.value as { title: string; group: string | null }[];
            const work = tabs.filter((t) => t.title === "Work");
            expect(work).toHaveLength(2);
            expect(tabs.find((t) => t.title === "Person")?.group).toBeNull();
            return work.map((t) => t.group);
          },
          { timeout: 5000 },
        );
        grouped = groups[0] !== null && groups[0] === groups[1];
      }
    }, 90000);
    for (const [name, args] of [...actions, ["tabs", { action: "select" }] as const]) {
      const key = label(name, args);
      if (mode === "own")
        // A new tab opens in the last active window.
        (key === "tabs new" ? it.fails : it)(`own: ${key} keeps the second window's tab visible`, () =>
          expect(extraVisibility.get(key)).toBe("visible"),
        );
      const hidesTab = key === "click #popup" || key === "tabs select" || (key === "tabs new" && mode === "attach");
      (hidesTab ? it.fails : it)(`${mode}: ${key} keeps the person's tab visible`, () => {
        expect(checks.get(key)!.visible).toBe("visible");
      });
      (key === "tabs new" ? it.fails : it)(`${mode}: ${key} sends no foreground target creation`, () => {
        expect(checks.get(key)!.foreground).toBe(0);
      });
    }
    if (mode === "attach") {
      // Attached tabs are tracked by the host but have no tab group.
      it.fails("attach: work tabs share their own group", () => expect(grouped).toBe(true));
      // The initial tab is created without a background option.
      it.fails("attach: opens the initial tab in the background", () =>
        expect(checks.get("startup")!.foreground).toBe(0));
      it.fails("attach: opening the initial tab keeps the person's tab visible", () =>
        expect(checks.get("startup")!.visible).toBe("visible"));
      // The host types in the hidden tab without requesting a person.
      it.fails("attach: hidden work requests a person", () => expect(requested).toBe(true));
      it("attach: hidden work leaves the person active", () => expect(hidden).toEqual(stable));
    }
  });
}

describe.skipIf(!!reason)("sharing: tabs", () => {
  let close: () => Promise<void>;
  afterAll(async () => {
    await close?.();
  });
  it("sharing: tabs never activates another session's held tab", async () => {
    const s = await session("shared", (fn) => {
      close = fn;
    });
    await s.ok("browser_navigate", { url });
    await s.ok("browser_navigate", { url: other }, second);
    const a = await s.record.observe(s.context.pages().find((p) => p.url() === new URL(url).href)!);
    const b = s.context.pages().find((p) => p.url() === new URL(other).href)!;
    const held = await s.record.observe(b);
    await a.focus();
    await s.ok("browser_type", { target: "#field", text: "one" });
    expect(await held.visible()).toBe("hidden");
    const refusal = await s.call("browser_tabs", { action: "select", index: s.context.pages().indexOf(b) });
    expect(refusal.error).toBe(true);
    expect(refusal.text).toContain("is in use by another agent session");
    expect(await a.state()).toEqual(stable);
    expect(s.record.events.activation).not.toContain(held.targetId);
  }, 45000);
});
