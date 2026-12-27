import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { htmlPages } from "./helpers/html-pages.js";
import { sandbox } from "./helpers/sandbox.js";

/** The elements nearest to a target that is not on the page, on a real Google Chrome through dist/. */
const bin = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "bin", "mcp.js");
const reason = chromeUnavailable();

// A cart whose button the page draws again with a new name, and a sign-in that turns from a
// link into a button, both when "Change the page" is clicked (the page's own script, which
// browser_evaluate's isolated world cannot call). The fields hold values that must never show in
// the block.
const PAGE = `<main><h1>Your cart</h1>
<div id="slot"><button>Add to cart</button></div>
<a href="#signin">Sign in</a>
<label>Email <input value="alice@example.com"></label>
<label>Password <input type="password" value="hunter2-secret"></label>
<button onclick="redraw()">Change the page</button></main>
<script>
function redraw() {
  slot.innerHTML = "<button>Added to cart</button>";
  document.querySelector("a").outerHTML = "<button>Sign in</button>";
}
</script>`;

async function server(nearest: "on" | "off") {
  const sb = sandbox();
  const pages = await htmlPages();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--headless", "--nearest", nearest, "--user-data-dir", join(sb.home, "profile")],
    env: sb.env as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  const client = new Client({ name: "nearest", version: "0.0.0" });
  onTestFinished(async () => {
    await client.close();
    await Promise.all([pages.close(), stopSandboxProcesses(sb.home)]);
    sb.cleanup();
  });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: { text?: string }[] };
    return res.content.map((c) => c.text ?? "").join("\n");
  };
  return { call, url: pages.url(PAGE) };
}

/** The ref a snapshot gives the element with `role` and `name`. */
function refIn(snapshot: string, role: string, name: string): string {
  const ref = new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot)?.[1];
  if (!ref) throw new Error(`no ${role} "${name}" in:\n${snapshot}`);
  return ref;
}

describe.skipIf(reason !== undefined)(reason ? `nearest (skipped: ${reason})` : "nearest", () => {
  it("lists the nearest elements under a stale ref's error, names and refs only", async () => {
    const { call, url } = await server("on");
    await call("browser_navigate", { url });
    const before = await call("browser_snapshot", {});
    const cart = refIn(before, "button", "Add to cart");
    const signIn = refIn(before, "link", "Sign in");
    await call("browser_click", { target: refIn(before, "button", "Change the page") });

    const stale = await call("browser_click", { target: cart });
    expect(stale).toMatch(/not found|no longer on the page/);
    expect(stale).toContain("### Nearest on the page");
    expect(stale).toMatch(/- button "Added to cart" \[ref=(?:f\d+)?e\d+\]: same role, name 91% alike/);

    const after = await call("browser_snapshot", {});
    const moved = await call("browser_click", { target: signIn });
    expect(moved).toContain(
      `- button "Sign in" [ref=${refIn(after, "button", "Sign in")}]: same name, a button, not a link`,
    );

    const selector = await call("browser_click", { target: 'role=button[name="Add to kart"]' });
    expect(selector).toContain('- button "Added to cart"');

    for (const text of [stale, moved, selector]) {
      expect(text).not.toContain("alice@example.com");
      expect(text).not.toContain("hunter2-secret");
    }
  });

  it("adds nothing with --nearest off", async () => {
    const { call, url } = await server("off");
    await call("browser_navigate", { url });
    const before = await call("browser_snapshot", {});
    const cart = refIn(before, "button", "Add to cart");
    await call("browser_click", { target: refIn(before, "button", "Change the page") });
    const stale = await call("browser_click", { target: cart });
    expect(stale).toMatch(/not found|no longer on the page/);
    expect(stale).not.toContain("Nearest on the page");
  });
});
