import { registerRefusal } from "../src/passkey-register.js";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import {
  type HostPattern,
  CAPTCHA_POLICY_KINDS,
  disabledTools,
  hostAllowed,
  navigationVerdict,
  parseHostPattern,
  policyRefusal,
  privateFileRefusal,
} from "../src/policy.js";
import { identityStateDir } from "../src/ids.js";
import { identitySettingsPath, writeIdentitySettings } from "../src/settings.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** The policy of identity.json: host patterns, parsing and the refusals it adds. */

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

function patterns(...raw: string[]): HostPattern[] {
  return raw.map((r) => {
    const p = parseHostPattern(r);
    if ("error" in p) throw new Error(p.error);
    return p;
  });
}

describe("host patterns", () => {
  it("match a host on its default port, subdomains with *., and any port with :*", () => {
    const allowed = patterns("example.com", "*.example.com", "localhost:*", "dev.test:8443", "[::1]:*");
    const ok = (url: string) => hostAllowed(allowed, new URL(url));
    expect(ok("https://example.com/login")).toBe(true);
    expect(ok("http://example.com/")).toBe(true);
    expect(ok("https://example.com:8443/")).toBe(false);
    expect(ok("https://api.example.com/")).toBe(true);
    expect(ok("https://a.b.example.com/")).toBe(true);
    expect(ok("https://notexample.com/")).toBe(false);
    expect(ok("https://example.com.evil.test/")).toBe(false);
    expect(ok("http://localhost:3000/")).toBe(true);
    expect(ok("https://dev.test:8443/")).toBe(true);
    expect(ok("https://dev.test/")).toBe(false);
    expect(ok("http://[::1]:9000/")).toBe(true);
    expect(ok("http://127.0.0.1:3000/")).toBe(false);
  });

  it("are case-insensitive and compared in their ASCII form", () => {
    expect(hostAllowed(patterns("EXAMPLE.com"), new URL("https://example.COM/"))).toBe(true);
    expect(hostAllowed(patterns("bücher.example"), new URL("https://xn--bcher-kva.example/"))).toBe(true);
  });

  it("refuse what is not a host pattern", () => {
    for (const bad of [
      "https://example.com",
      "example.com/path",
      "*",
      "*.com",
      "ex ample.com",
      "a.*.com",
      "host:0",
      "host:99999",
      "",
    ])
      expect(parseHostPattern(bad), bad).toHaveProperty("error");
  });

  it("let a tab show about:blank and an allowed blob:, and refuse other schemes", () => {
    const allowed = patterns("example.com");
    expect(navigationVerdict(allowed, "about:blank")).toEqual({ allowed: true });
    expect(navigationVerdict(allowed, "blob:https://example.com/0f1e")).toEqual({ allowed: true });
    expect(navigationVerdict(allowed, "blob:https://evil.test/0f1e")).toEqual({ allowed: false, target: "evil.test" });
    expect(navigationVerdict(allowed, "data:text/html,hi")).toEqual({ allowed: false, target: "a data: URL" });
    expect(navigationVerdict(allowed, "file:///etc/hosts")).toEqual({ allowed: false, target: "a file: URL" });
    expect(navigationVerdict(allowed, "chrome-error://chromewebdata/")).toEqual({ allowed: "error-page" });
  });
});

describe("the policy key of identity.json", () => {
  it("is checked as a whole", () => {
    const policy = {
      allowedDomains: ["example.com", "*.example.com"],
      disabled: ["captcha" as const, "passkey" as const],
      autoSubmit: false,
      passkey: { userVerification: "person" as const, register: "person" as const },
    };
    expect(writeIdentitySettings("shop", { policy }, sb.env).policy).toEqual(policy);
    expect(() =>
      writeIdentitySettings("shop", { policy: { passkey: { userVerification: "always" as never } } }, sb.env),
    ).toThrow(/userVerification must be "simulated" or "person"/);
    expect(() =>
      writeIdentitySettings("shop", { policy: { passkey: { register: "anyone" as never } } }, sb.env),
    ).toThrow(/register must be "agent" or "person"/);
    expect(() => writeIdentitySettings("shop", { policy: { allowedDomains: [] } }, sb.env)).toThrow(
      /policy.allowedDomains must be a list/,
    );
    expect(() => writeIdentitySettings("shop", { policy: { disabled: ["request_human" as never] } }, sb.env)).toThrow(
      /unknown feature "request_human"/,
    );
    // A captcha kind is a name of its own, and an unknown one is refused with the whole list.
    expect(() =>
      writeIdentitySettings("shop", { policy: { disabled: ["captcha:turnstile" as never] } }, sb.env),
    ).not.toThrow();
    expect(() => writeIdentitySettings("shop", { policy: { disabled: ["captcha:slider" as never] } }, sb.env)).toThrow(
      /unknown feature "captcha:slider" \(one of .*captcha:datadome/,
    );
    // The interstitial is not gated by policy yet: the list refuses it, with the entry named.
    expect(() =>
      writeIdentitySettings("shop", { policy: { disabled: ["captcha:interstitial" as never] } }, sb.env),
    ).toThrow(/unknown feature "captcha:interstitial"/);
    expect(() => writeIdentitySettings("shop", { policy: { extra: 1 } as never }, sb.env)).toThrow(
      /unknown key "policy.extra"/,
    );
  });

  it("refuses a setting a disabled feature needs, and the domain check with attach mode", () => {
    writeIdentitySettings("shop", { act: {} }, sb.env);
    expect(() => writeIdentitySettings("shop", { policy: { disabled: ["act"] } }, sb.env)).toThrow(
      /act is set while policy.disabled has "act"/,
    );
    // One write that drops the setting and adds the policy goes through.
    expect(writeIdentitySettings("shop", { act: null, policy: { disabled: ["act"] } }, sb.env).policy).toEqual({
      disabled: ["act"],
    });
    expect(() => writeIdentitySettings("shop", { act: {} }, sb.env)).toThrow(/policy.disabled has "act"/);
    expect(() =>
      writeIdentitySettings("shop", { policy: { allowedDomains: ["example.com"] }, attach: "auto" }, sb.env),
    ).toThrow(/allowedDomains does not go with attach mode/);
  });

  it("lists in the policy page exactly the captcha kinds the policy accepts", () => {
    // The docs page and the list cannot drift: every name the policy knows is on the page, and the
    // page names nothing else.
    // From this file: packages/browser/test, then up three to the repository's apps/docs.
    const page = readFileSync(new URL("../../../apps/docs/content/docs/browser/policy.mdx", import.meta.url), "utf8");
    const listed = [...page.matchAll(/`(?:captcha:)?([a-z][a-z0-9-]*)`/g)]
      .map((m) => m[1] ?? "")
      .filter((name) => (CAPTCHA_POLICY_KINDS as readonly string[]).includes(name));
    expect(new Set(listed)).toEqual(new Set(CAPTCHA_POLICY_KINDS));
    const tick = String.fromCharCode(96);
    for (const kind of CAPTCHA_POLICY_KINDS) expect(page).toContain(tick + kind + tick);
  });

  it("turns run_code off always and the network tools with allowedDomains", () => {
    expect([...disabledTools({}).keys()]).toEqual(["browser_run_code_unsafe"]);
    const tools = disabledTools({ allowedDomains: ["example.com"], disabled: ["evaluate", "login"] });
    for (const t of ["browser_evaluate", "browser_login", "browser_run_code_unsafe", "browser_route"])
      expect(tools.has(t), t).toBe(true);
    expect(disabledTools(undefined).size).toBe(0);
  });

  it("writes format 22 of identity.json for a policy with a captcha kind", () => {
    // An older build reads 21; the entry has to sit in a format it refuses to misread.
    addIdentity("shop", sb.env);
    writeIdentitySettings("shop", { policy: { disabled: ["captcha:turnstile"] } }, sb.env);
    const file = JSON.parse(readFileSync(identitySettingsPath("shop", sb.env), "utf8")) as { version: number };
    expect(file.version).toBe(22);
  });

  it("keeps the solve tool listed when only a captcha kind is disabled", () => {
    // A captcha kind turns that kind off inside the tool; it is not a tool feature.
    const tools = disabledTools({ disabled: ["captcha:turnstile"] });
    expect(tools.has("browser_solve_captcha")).toBe(false);
    expect([...tools.keys()]).toEqual(["browser_run_code_unsafe"]);
    expect(() => writeIdentitySettings("shop", { policy: { disabled: ["captcha:turnstile"] } }, sb.env)).not.toThrow();
  });
});

describe("policyRefusal", () => {
  const call = () => ({
    id: "shop",
    policy: { allowedDomains: ["example.com"] },
  });

  it("refuses a navigation to another host with the host and the allowed list", () => {
    expect(policyRefusal(call(), "browser_navigate", { url: "https://example.com/a" })).toBeUndefined();
    const refused = policyRefusal(call(), "browser_navigate", { url: "evil.test/x" });
    expect(refused).toContain("evil.test");
    expect(refused).toContain("example.com");
    expect(policyRefusal(call(), "browser_tabs", { action: "new", url: "https://evil.test" })).toContain("evil.test");
    expect(policyRefusal(call(), "browser_tabs", { action: "new", isolatedContext: "other" })).toContain(
      "isolatedContext",
    );
  });

  it("gives browser_probe the same host check as a navigation", () => {
    expect(policyRefusal(call(), "browser_probe", { url: "https://example.com/a" })).toBeUndefined();
    expect(policyRefusal(call(), "browser_probe", { url: "https://evil.test/x" })).toContain("evil.test");
  });

  it("refuses a file argument inside turno's own folders for any identity, policy or not, by any path", () => {
    addIdentity("plain", sb.env);
    const file = identitySettingsPath("plain", sb.env);
    const refused = (args: Record<string, unknown>, cwd = sb.home) =>
      privateFileRefusal("browser_snapshot", args, cwd, sb.env);
    expect(
      privateFileRefusal("browser_evaluate", { function: "() => ({ origins: [] })", filename: file }, sb.home, sb.env),
    ).toContain("turno's own folders");
    // A file in the state folder that does not exist yet, under a folder that does not either.
    const state = join(dirname(identityStateDir("plain", sb.env)), "new", "script-origins.json");
    expect(privateFileRefusal("browser_route", { bodyFile: state }, sb.home, sb.env)).toContain("turno's own folders");
    expect(refused({ filename: state })).toContain("turno's own folders");
    expect(refused({ filename: "share/turno/x.md" }, `${sb.home}/.local`)).toContain("turno's own folders");
    expect(refused({ filename: "page.md" })).toBeUndefined();
    expect(refused({ filename: "identity.json", _meta: { cwd: dirname(file) } })).toContain("turno's own folders");
    expect(privateFileRefusal("browser_file_upload", { paths: ["ok.txt", file] }, sb.home, sb.env)).toContain(
      "turno's own folders",
    );
    if (process.platform !== "linux")
      expect(refused({ filename: file.toUpperCase() })).toContain("turno's own folders");
    if (process.platform !== "win32") {
      // A link to a file that does not exist yet, and a folder link into turno's state.
      symlinkSync(join(dirname(file), "later.md"), join(sb.home, "link.md"));
      expect(refused({ filename: "link.md" })).toContain("turno's own folders");
      symlinkSync(dirname(identityStateDir("plain", sb.env)), join(sb.home, "state-link"));
      expect(refused({ filename: "state-link/plain/script-origins.json" })).toContain("turno's own folders");
    }
  });

  it("reads a relative turno folder from the process's folder, and follows a link one name at a time", () => {
    // A relative state folder, one name long, that does not exist yet.
    const name = `turno-state-${process.pid}-${Date.now()}`;
    const env = { ...sb.env, TURNO_STATE_DIR: name };
    expect(existsSync(name)).toBe(false);
    expect(
      privateFileRefusal("browser_snapshot", { filename: join(process.cwd(), name, "x.json") }, sb.home, env),
    ).toContain("turno's own folders");
    if (process.platform === "win32") return;
    // A link to a file that does not exist yet, through a linked folder and then `..`: the `..`
    // leads to the parent of the folder the link points to, not back to where the link is.
    addIdentity("hop", sb.env);
    const folder = dirname(identitySettingsPath("hop", sb.env));
    symlinkSync(folder, join(sb.home, "hop"));
    symlinkSync("hop/../later.md", join(sb.home, "through.md"));
    const refused = privateFileRefusal("browser_snapshot", { filename: "through.md" }, sb.home, sb.env);
    expect(refused).toContain("turno's own folders");
  });
});

describe("the vault under a policy", () => {
  it("refuses what the policy turns off before reading the secret store", async () => {
    addIdentity("shop", sb.env);
    writeIdentitySettings("shop", { policy: { disabled: ["login"], autoSubmit: false } }, sb.env);
    expect(() => vaultSetSubmit("shop", "auto", { env: sb.env })).toThrow(/autoSubmit/);
    expect(vaultSetSubmit("shop", "confirm", { env: sb.env })).toBe("confirm");
    await expect(
      vaultAdd(
        "shop",
        "site",
        { urls: ["https://example.com/login"], username: "alice", password: "x" },
        { env: sb.env },
      ),
    ).rejects.toThrow(/"login" in its policy/);
  });

  it("leaves passkey registration to the person when the policy says so", () => {
    expect(registerRefusal("shop", "github", { passkey: { register: "person" } })).toMatch(
      /passkey.register to "person": the person adds the passkey with `turno-browser vault passkey add shop github`/,
    );
    expect(registerRefusal("shop", "github", { passkey: { register: "agent" } })).toBeUndefined();
  });
});

it("checks file arguments against the configured folder", () => {
  const env = { ...sb.env, TURNO_CONFIG_DIR: join(sb.home, "privé") };
  sb.write("privé/settings", "");
  const refused = (filename: string) => privateFileRefusal("browser_snapshot", { filename }, sb.home, env);
  expect(refused("privé/settings")).toContain("turno's own folders");
  expect(refused("privé2/settings")).toBeUndefined();
  if (process.platform === "darwin" || process.platform === "win32") {
    for (const file of ["PRIVÉ/settings", "PrIvÉ/settings", "PRIVÉ/new/settings"])
      expect(refused(file)).toContain("turno's own folders");
  }
});

it("checks an absolute NFD file name against an NFC config folder on disk", () => {
  const env = { ...sb.env, TURNO_CONFIG_DIR: join(sb.home, "café", "private") };
  const original = sb.write("café/private/settings", "original");
  const filename = join(sb.home, "cafe\u0301", "private", "settings");
  const refusal = () => privateFileRefusal("browser_snapshot", { filename }, sb.home, env);
  if (process.platform === "darwin") {
    expect(readFileSync(filename, "utf8")).toBe("original");
    expect(refusal()).toContain("turno's own folders");
  } else {
    // Linux compares exactly. Windows folds case, but NTFS also keeps NFC and NFD separate.
    expect(existsSync(filename)).toBe(false);
    sb.write("cafe\u0301/private/settings", "other");
    expect(readFileSync(filename, "utf8")).toBe("other");
    expect(readFileSync(original, "utf8")).toBe("original");
    expect(refusal()).toBeUndefined();
  }
});
