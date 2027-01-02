import type { Page } from "patchright-core";
import { describe, expect, it, vi } from "vitest";
import { REDACTED, credentialName, redactNetworkText } from "../src/network-redact.js";
import { Redactor } from "../src/redact.js";
import {
  SENSITIVE_MARK,
  fieldKind,
  focusedField,
  maskSnapshot,
  maskSnapshotJSON,
  maskSnapshots,
  namesTarget,
  secretField,
  secretValues,
  typesIntoSensitive,
  writesText,
} from "../src/sensitive.js";
import { cookieMaskReason } from "../src/storage-mask.js";
import { TargetReads, deadlineIn } from "../src/target-read.js";
import type { Deadline } from "../src/target-read.js";

const field = (o: Partial<{ type: string; autocomplete: string; name: string; id: string }>) => ({
  type: "text",
  autocomplete: "",
  name: "",
  id: "",
  ...o,
});

describe("the typed fields of a call", () => {
  it("reads each typed field's info once", async () => {
    const fields = {
      e1: { tag: "input", type: "email", autocomplete: "username", name: "email", id: "", text: "", css: "#e" },
      e2: { tag: "input", type: "text", autocomplete: "", name: "card_number", id: "", text: "", css: "#c" },
    };
    const evaluates: Record<string, number> = {};
    const read = (selector: string) => {
      const key = selector.replace(/^aria-ref=/, "") as keyof typeof fields;
      evaluates[key] = (evaluates[key] ?? 0) + 1;
      return { info: fields[key], seen: { role: "textbox", name: key, label: "", landmark: "" } };
    };
    const page = {
      locator: (selector: string) => ({ evaluate: async () => read(selector) }),
      // The checks' look at a target (`TargetReads.judge`).
      $$eval: async (selector: string) => ({ count: 1, read: { ...read(selector), only: true } }),
    } as unknown as Page;
    const args = {
      fields: [
        { name: "Email", type: "textbox", target: "e1", value: "ada@example.com" },
        { name: "Card", type: "textbox", target: "e2", value: "4242424242424242" },
      ],
    };
    const reads = new TargetReads();
    expect(
      await typesIntoSensitive(page, "browser_fill_form", args, deadlineIn(5_000), undefined, reads),
    ).toBeUndefined();
    expect(await secretValues(page, "browser_fill_form", args, undefined, reads)).toEqual(["4242424242424242"]);
    expect(evaluates).toEqual({ e1: 1, e2: 1 });
  });
});

describe("the fields a form writes to", () => {
  const fields = {
    e1: { tag: "input", type: "text", autocomplete: "username", name: "user", id: "", text: "", css: "#u" },
    e2: { tag: "input", type: "password", autocomplete: "", name: "pw", id: "", text: "", css: "#p" },
    e3: { tag: "select", type: "select-one", autocomplete: "", name: "plan", id: "", text: "", css: "#s" },
  };
  const pageOf = (looked: string[]) =>
    ({
      locator: () => ({ evaluate: async () => undefined }),
      $$eval: async (selector: string) => {
        const key = selector.replace(/^aria-ref=/, "");
        looked.push(key);
        const info = fields[key as keyof typeof fields];
        return info
          ? { count: 1, read: { info, seen: { role: "textbox", name: key, label: "", landmark: "" }, only: true } }
          : { count: 0 };
      },
    }) as unknown as Page;

  it("checks a slider as the text upstream fills into it, and keeps its value out of a recording", async () => {
    const args = { fields: [{ name: "Password", type: "slider", target: "e2", value: "hunter2" }] };
    const page = pageOf([]);
    const reads = new TargetReads();
    const refused = await typesIntoSensitive(page, "browser_fill_form", args, deadlineIn(5_000), undefined, reads);
    expect(refused).toBe("password");
    // What a recording masks: a vault password the call may fill there.
    expect(await secretValues(page, "browser_fill_form", args, undefined, reads)).toEqual(["hunter2"]);
  });

  it("judges every target it writes to, whatever its value, and none it only empties", async () => {
    const looked: string[] = [];
    const args = {
      fields: [
        { name: "User", type: "textbox", target: "e1", value: "ada" },
        { name: "Plan", type: "combobox", target: "e3", value: "Pro" },
        { name: "Note", type: "textbox", target: "e9", value: "" },
      ],
    };
    expect(await typesIntoSensitive(pageOf(looked), "browser_fill_form", args, deadlineIn(5_000))).toBeUndefined();
    expect(looked.sort()).toEqual(["e1", "e3"]);
    // A box it checks that is not there: refused, and nothing of the form is written.
    const missing = {
      fields: [...args.fields, { name: "Terms", type: "checkbox", target: "e8", value: "true" }],
    };
    expect(await typesIntoSensitive(pageOf([]), "browser_fill_form", missing, deadlineIn(5_000))).toMatchObject({
      error: expect.stringContaining("e8"),
    });
  });
});

describe("the keys that write text", () => {
  it("weighs every modifier, in any order, as the engine does", () => {
    const writes = [
      "a",
      "Space",
      "Shift+a",
      "Shift+KeyA",
      "Digit4",
      "+",
      "Shift++",
      "Control+v",
      "ControlOrMeta+v",
      "Meta+v",
      "Control+Shift+v",
      "Shift+Insert",
      "AltGraph+q",
      "a+Control",
    ];
    const silent = [
      "Control+a",
      "Shift+Control+a",
      "Control+Shift+a",
      "Alt+a",
      "Control+Alt+a",
      "Control++",
      "Control+Alt+v",
      "Enter",
      "Tab",
      "Backspace",
      "Delete",
      "ArrowLeft",
      "Insert",
      "Control+Insert",
      "",
    ];
    expect(writes.filter((key) => !writesText(key))).toEqual([]);
    expect(silent.filter((key) => writesText(key))).toEqual([]);
  });

  it("resolves a side's name to its modifier as the engine does, and reads a Numpad digit always", () => {
    const writes = [
      "ShiftLeft+a",
      "ShiftRight+KeyA",
      "ShiftLeft+Insert",
      "ControlLeft+v",
      "MetaRight+v",
      "Shift+Numpad1",
      "ShiftLeft+NumpadDecimal",
      // A Numpad digit is read with or without Shift: a Shift left down by a failed press writes it.
      "Numpad1",
      "NumpadDecimal",
      "Numpad0",
      "Control+Numpad1",
      "NumpadAdd",
      "NumpadDivide",
      // A name the check does not know is taken to write: the key waits for a read.
      "Unidentified",
      "Dead",
    ];
    const silent = [
      "ControlLeft+a",
      "AltRight+a",
      "MetaLeft+Shift+a",
      "ControlRight+Insert",
      "NumpadEnter",
      "Escape",
      "ArrowUp",
      "Home",
      "PageDown",
      "F5",
      "ShiftLeft",
    ];
    expect(writes.filter((key) => !writesText(key))).toEqual([]);
    expect(silent.filter((key) => writesText(key))).toEqual([]);
  });
});

describe("a call with no page to check its targets on", () => {
  it("is refused when it names a target, browser_fill_form's fields included", () => {
    expect(namesTarget({ target: "#pw", text: "hunter2" })).toBe(true);
    expect(namesTarget({ fields: [{ name: "Password", type: "textbox", target: "#pw", value: "x" }] })).toBe(true);
    expect(namesTarget({ key: "a" })).toBe(false);
    expect(namesTarget({ fields: [] })).toBe(false);
  });
});

describe("the sensitive field classifier", () => {
  it("knows passwords and one-time codes by type, autocomplete, name and id", () => {
    expect(fieldKind(field({ type: "password" }))).toBe("password");
    expect(fieldKind(field({ type: "PASSWORD" }))).toBe("password");
    expect(fieldKind(field({ autocomplete: "section-a current-password" }))).toBe("password");
    expect(fieldKind(field({ autocomplete: "new-password" }))).toBe("password");
    expect(fieldKind(field({ name: "user[password]" }))).toBe("password");
    expect(fieldKind(field({ id: "confirmPassword" }))).toBe("password");
    expect(fieldKind(field({ name: "passcode" }))).toBe("password");
    expect(fieldKind(field({ autocomplete: "one-time-code" }))).toBe("one-time code");
    expect(fieldKind(field({ name: "otp-1" }))).toBe("one-time code");
    expect(fieldKind(field({ id: "totpCode" }))).toBe("one-time code");
    expect(fieldKind(field({ name: "mfa_code" }))).toBe("one-time code");
    expect(fieldKind(field({ name: "2fa" }))).toBe("one-time code");
    expect(fieldKind(field({ id: "oneTimeCode" }))).toBe("one-time code");
  });

  it("tells card and secret fields, which flows keep out but the agent may fill, from plain ones", () => {
    expect(fieldKind(field({ autocomplete: "cc-number" }))).toBe("card");
    expect(fieldKind(field({ id: "user_pin" }))).toBe("secret");
    expect(fieldKind(field({ name: "api_token" }))).toBe("secret");
    expect(fieldKind(field({ name: "email", autocomplete: "username" }))).toBeUndefined();
    expect(fieldKind(field({ name: "spinner" }))).toBeUndefined();
    expect(fieldKind(field({ name: "passport" }))).toBe("secret");
    // A word that only contains the letters is not a one-time code field.
    expect(fieldKind(field({ name: "footprint" }))).toBe("secret");
    expect(secretField(field({ name: "footprint" }))).toBe(true);
    expect(secretField(field({ name: "city" }))).toBe(false);
  });

  it("knows a card number or expiry by its name alone, as by its autocomplete", () => {
    for (const name of [
      "cardnumber",
      "card_number",
      "cardNumber",
      "credit-card-number",
      "ccNum",
      "cc-exp",
      "cardExpiry",
    ])
      expect(fieldKind(field({ name }))).toBe("card");
    expect(fieldKind(field({ id: "creditcard" }))).toBe("card");
    // Card words inside other words, or a card field that holds no number, are plain.
    for (const name of ["discardNotes", "cardholder", "gift_card_message", "account_number"])
      expect(fieldKind(field({ name }))).toBeUndefined();
  });
});

describe("snapshot masking", () => {
  it.each([
    ["CVC", "cc-csc", "123", true],
    ["PIN", "", "42", true],
    ["cardNumber", "", "123", true],
    ["api_token", "", "xy", true],
    ["pin_code", "", "7", true],
    ["holder", "section-pay cc-name", "A", true],
    ["passengerName", "", "Alice", false],
    ["passport", "", "123", false],
    ["secretary", "", "Alice", false],
    ["compass", "", "N", false],
    ["classname", "", "A", false],
    ["tokenizer", "", "100", false],
    ["tokenAmount", "", "100", false],
    ["cc", "", "A", false],
    ["cc_email", "", "A", false],
    ["ccRecipient", "", "A", false],
    ["card_message", "", "A", false],
    ["cardTitle", "", "A", false],
    ["pin_code", "postal-code", "123", false],
    ["ccNumber", "", "123", true],
    ["cc_exp", "", "12", true],
    ["cardnumber", "", "123", true],
    ["cvcCode", "", "123", true],
    ["pinCode", "", "12", true],
    ["cardCvc", "", "123", true],
    ["CVCCode", "", "123", true],
    ["APIToken", "", "xy", true],
  ] as const)("checks snapshot masking for %s (%s)", async (name, autocomplete, value, masked) => {
    const frame = { evaluate: async () => [{ ...field({ name, autocomplete }), ref: "e1", value }] };
    const page = {
      mainFrame: () => frame,
      frames: () => [frame],
      ariaSnapshot: async () => `- textbox [ref=e1]: ${value}\n- textbox [ref=e2]: ${value}`,
    };
    const onFields = vi.fn();
    maskSnapshots(page as unknown as Page, onFields);
    expect(await page.ariaSnapshot()).toBe(
      `- textbox [ref=e1]: ${masked ? SENSITIVE_MARK : value}\n- textbox [ref=e2]: ${value}`,
    );
    expect(onFields).not.toHaveBeenCalled();
  });

  it("masks text children of a field with a placeholder and keeps sibling values", () => {
    const lines = [
      '- textbox "CVC" [ref=e5]:',
      '  - /placeholder: "123"',
      '  - text: "456"',
      "  - /url: /form",
      '  - text: "789"',
      '- textbox "City" [ref=e6]:',
      "  - text: Paris",
    ];
    const out = maskSnapshot(lines.join("\n"), new Set(["e5"]));
    lines[2] = lines[4] = `  - text: ${SENSITIVE_MARK}`;
    expect(out).toBe(lines.join("\n"));
  });

  it.each(["Card #", "PIN: 4 digits", "Owner''s {PIN}"])("masks a quoted key for %s", (label) => {
    const head = `- 'textbox "${label}" [ref=e5]':`;
    expect(maskSnapshot(`${head} "7"`, new Set(["e5"]))).toBe(`${head} ${SENSITIVE_MARK}`);
  });

  const snapshot = [
    "- generic [ref=e2]:",
    '  - textbox "Password" [ref=e6]: hunter22',
    '  - textbox "Digit" [active] [ref=e7] [cursor=pointer]: "4"',
    '  - textbox "User" [ref=e8]: ada',
    '  - textbox "Empty" [ref=e9]',
    "  - iframe [ref=e10]:",
    '    - textbox "Inner" [ref=f1e3]: inner-secret',
  ].join("\n");

  it("replaces the value of each sensitive ref, whatever its length, and nothing else", () => {
    const out = maskSnapshot(snapshot, new Set(["e6", "e7", "e9", "f1e3"]));
    expect(out).toContain(`textbox "Password" [ref=e6]: ${SENSITIVE_MARK}`);
    expect(out).toContain(`textbox "Digit" [active] [ref=e7] [cursor=pointer]: ${SENSITIVE_MARK}`);
    expect(out).toContain('textbox "User" [ref=e8]: ada');
    expect(out).toContain('textbox "Empty" [ref=e9]\n');
    expect(out).toContain(`textbox "Inner" [ref=f1e3]: ${SENSITIVE_MARK}`);
    expect(out).toContain("- generic [ref=e2]:");
    expect(maskSnapshot(snapshot, new Set())).toBe(snapshot);
  });

  it("masks the JSON form the same way", () => {
    const json = [
      {
        role: "generic",
        ref: "e2",
        children: ["Password", { role: "textbox", name: "Password", ref: "e6", text: "hunter22" }],
      },
      { role: "textbox", name: "User", ref: "e8", text: "ada" },
    ];
    const out = maskSnapshotJSON(json, new Set(["e6"])) as unknown as Record<string, unknown>[];
    expect(JSON.stringify(out)).not.toContain("hunter22");
    expect((out[0]!.children as unknown[])[1]).toEqual({
      role: "textbox",
      name: "Password",
      ref: "e6",
      text: SENSITIVE_MARK,
    });
    expect(out[1]).toEqual({ role: "textbox", name: "User", ref: "e8", text: "ada" });
  });
});

describe("values read from sensitive fields", () => {
  it("are redacted as the field mark in every encoding, codes only for a while", () => {
    const r = new Redactor();
    r.addField("Pers0n pw&", SENSITIVE_MARK);
    r.addField("482913", SENSITIVE_MARK, 1_000, 0);
    r.addField("ab", SENSITIVE_MARK);
    expect(r.text("a Pers0n pw& b Pers0n%20pw%26 c 482913 ab", 500)).toBe(
      `a ${SENSITIVE_MARK} b ${SENSITIVE_MARK} c ${SENSITIVE_MARK} ab`,
    );
    expect(r.text("482913", 2_000)).toBe("482913");
    expect(r.labelsIn("x Pers0n pw& x", (l) => /sensitive/.test(l))).toEqual(["sensitive field"]);
  });

  it("never take over a vault value's label, and a vault value takes over theirs", () => {
    const r = new Redactor();
    r.add("vault-pass-1", "github password");
    r.addField("vault-pass-1", SENSITIVE_MARK);
    expect(r.text("vault-pass-1")).toBe("[vault: github password]");
    r.addField("typed-pass-2", SENSITIVE_MARK);
    r.add("typed-pass-2", "gitlab password");
    expect(r.text("typed-pass-2")).toBe("[vault: gitlab password]");
  });
});

describe("credentials in network output", () => {
  it("tells credential names from the others", () => {
    for (const name of [
      "access_token",
      "id_token",
      "refresh_token",
      "token",
      "code",
      "session",
      "sid",
      "connect.sid",
      "PHPSESSID",
      "JSESSIONID",
      "sessionId",
      "api_key",
      "apiKey",
      "key",
      "secret",
      "client_secret",
      "password",
      "user[password]",
      "code_verifier",
      "X-Amz-Security-Token",
      "X-Amz-Signature",
      "x-api-key",
      "x-csrf-token",
      "auth_code",
      "id_token_hint",
    ])
      expect(credentialName(name), name).toBe(true);
    for (const name of [
      "page",
      "user",
      "name",
      "status_code",
      "country_code",
      "grant_type",
      "token_type",
      "token_endpoint",
      "expires_in",
      "state",
      "content-type",
      "sec-websocket-key",
      "authorization_endpoint",
    ])
      expect(credentialName(name), name).toBe(false);
  });

  it("reads pass, totp and hotp as a credential's whole name in headers, fields and cookies, never inside a longer word", () => {
    for (const name of ["pass", "Pass", "totp", "TOTP", "hotp", "passcode", "PassCode", "otp"])
      expect(credentialName(name), name).toBe(true);
    for (const name of ["passenger", "compass", "surpass", "boarding_pass", "pass_through", "passport"])
      expect(credentialName(name), name).toBe(false);
    const out = redactNetworkText(
      [
        "    totp: 482193",
        "    pass: kettle7",
        "    passenger: ana",
        "",
        "pass=kettle7&hotp=771204&compass=north",
      ].join("\n"),
    );
    expect(out).toBe(
      [
        `    totp: ${REDACTED}`,
        `    pass: ${REDACTED}`,
        "    passenger: ana",
        "",
        `pass=${REDACTED}&hotp=${REDACTED}&compass=north`,
      ].join("\n"),
    );
    expect(cookieMaskReason({ name: "pass", value: "kettle7", httpOnly: false })).toBeDefined();
    expect(cookieMaskReason({ name: "totp", value: "482193", httpOnly: false })).toBeDefined();
    expect(cookieMaskReason({ name: "boarding_pass", value: "row12", httpOnly: false })).toBeUndefined();
  });

  it("redacts header values, keeping the scheme and cookie names", () => {
    const text = [
      "  Request headers",
      "    authorization: Bearer abc.def.ghi",
      "    proxy-authorization: Basic dXNlcjpwYXNz",
      "    cookie: sid=abc; theme=dark",
      "    x-api-key: k-123",
      "    accept: */*",
      "",
      "  Response headers",
      "    set-cookie: sid=new1; Path=/; HttpOnly",
      "other=new2; Secure",
      "    content-type: application/json",
    ].join("\n");
    const out = redactNetworkText(text);
    expect(out).toContain(`authorization: Bearer ${REDACTED}`);
    expect(out).toContain(`proxy-authorization: Basic ${REDACTED}`);
    expect(out).toContain(`cookie: sid=${REDACTED}; theme=${REDACTED}`);
    expect(out).toContain(`x-api-key: ${REDACTED}`);
    expect(out).toContain("accept: */*");
    expect(out).toContain(`set-cookie: sid=${REDACTED}; Path=/; HttpOnly`);
    expect(out).toContain(`other=${REDACTED}; Secure`);
    expect(out).toContain("content-type: application/json");
    for (const v of ["abc.def.ghi", "dXNlcjpwYXNz", "k-123", "new1", "new2"]) expect(out).not.toContain(v);
  });

  it("redacts query, fragment and form parameters, and JSON fields, keeping the rest", () => {
    expect(
      redactNetworkText("1. [GET] https://x.example/cb?code=c1&state=s1#access_token=t1&expires_in=60 => [200] OK"),
    ).toBe(
      `1. [GET] https://x.example/cb?code=${REDACTED}&state=s1#access_token=${REDACTED}&expires_in=60 => [200] OK`,
    );
    expect(redactNetworkText("grant_type=refresh_token&refresh_token=r1&client_secret=cs1")).toBe(
      `grant_type=refresh_token&refresh_token=${REDACTED}&client_secret=${REDACTED}`,
    );
    expect(redactNetworkText("user%5Bpassword%5D=p1&user%5Bemail%5D=a%40b")).toBe(
      `user%5Bpassword%5D=${REDACTED}&user%5Bemail%5D=a%40b`,
    );
    expect(redactNetworkText('{"access_token":"t1","expires_in":60,"user":{"name":"ada","session":"s1"}}')).toBe(
      `{"access_token":"${REDACTED}","expires_in":60,"user":{"name":"ada","session":"${REDACTED}"}}`,
    );
    expect(redactNetworkText('### Result\n{"password": "p1", "token": 123, "ok": true}')).toBe(
      `### Result\n{"password": "${REDACTED}", "token": "${REDACTED}", "ok": true}`,
    );
  });

  it("reads a JSON mode result field by field, keeping its layout", () => {
    const payload = {
      result: "#2 [POST] https://x.example/api?token=t1\n\n  Request headers\n    authorization: Bearer b1",
      page: "https://x.example/",
    };
    const out = redactNetworkText(JSON.stringify(payload, null, 2));
    expect(JSON.parse(out)).toEqual({
      result: `#2 [POST] https://x.example/api?token=${REDACTED}\n\n  Request headers\n    authorization: Bearer ${REDACTED}`,
      page: "https://x.example/",
    });
    expect(out).toBe(JSON.stringify(JSON.parse(out), null, 2));
    const plain = '{"a":1}';
    expect(redactNetworkText(plain)).toBe(plain);
  });
});

describe("the focus read of a key press, around its second read", () => {
  /** A page whose main frame answers `reads` in turn (an Error rejects), then whatever `next` gives. */
  function pageOf(reads: unknown[], next: () => unknown) {
    const state = { closed: false, calls: 0 };
    const frame = {
      evaluate: async () => {
        state.calls++;
        const got = reads.length ? reads.shift() : next();
        if (got instanceof Error) throw got;
        return got;
      },
    };
    const page = { mainFrame: () => frame, isClosed: () => state.closed } as unknown as Page;
    return { page, state };
  }
  const cut = () => new Error("frame.evaluate: Execution context was destroyed, most likely because of a navigation");

  it("reads again after each time its walk starts again", async () => {
    const field = { type: "text", autocomplete: "", name: "note", id: "note" };
    const { page, state } = pageOf([cut(), "none", cut(), "none", field], () => "none");
    const by: Deadline = { showBy: Date.now() + 5_000, until: Date.now() + 5_000, ms: 5_000 };
    expect(await focusedField(page, by)).toEqual(field);
    expect(state.calls).toBe(5);
  });

  it("reports unread once the page closes during the pause before the second read", async () => {
    const { page, state } = pageOf([cut(), "none"], () =>
      state.closed ? new Error("frame.evaluate: Target page, context or browser has been closed") : "none",
    );
    // The second read answered "none": the page closes 20 ms into the pause that follows.
    const own = page.mainFrame().evaluate;
    Object.assign(page.mainFrame(), {
      evaluate: async (...args: unknown[]) => {
        const got = await (own as (...a: unknown[]) => Promise<unknown>)(...args);
        if (state.calls === 2) setTimeout(() => (state.closed = true), 20);
        return got;
      },
    });
    const by: Deadline = { showBy: Date.now() + 5_000, until: Date.now() + 5_000, ms: 5_000 };
    const start = Date.now();
    expect(await focusedField(page, by)).toBe("unread");
    expect(state.calls).toBe(3);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  /** The result of `focusedField` once it has one, and whether it has. */
  function track(read: Promise<unknown>) {
    const out: { done: boolean; value?: unknown } = { done: false };
    void read.then((value) => Object.assign(out, { done: true, value }));
    return out;
  }

  it("reports unread once the deadline runs out during the pause before the second read", async () => {
    vi.useFakeTimers();
    try {
      const { page, state } = pageOf([cut(), "none"], () => "none");
      const by: Deadline = { showBy: Date.now() + 40, until: Date.now() + 40, ms: 40 };
      const read = track(focusedField(page, by));
      await vi.advanceTimersByTimeAsync(0);
      expect(state.calls).toBe(2);
      // The pause is cut to the 40 ms left: still waiting at 39 ms, over at 40 ms with no other read.
      await vi.advanceTimersByTimeAsync(39);
      expect(read.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toEqual({ done: true, value: "unread" });
      expect(state.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the second time after the full pause when the deadline leaves room", async () => {
    vi.useFakeTimers();
    try {
      const { page, state } = pageOf([cut(), "none"], () => "none");
      const by: Deadline = { showBy: Date.now() + 5_000, until: Date.now() + 5_000, ms: 5_000 };
      const read = track(focusedField(page, by));
      await vi.advanceTimersByTimeAsync(0);
      expect(state.calls).toBe(2);
      await vi.advanceTimersByTimeAsync(99);
      expect(state.calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.calls).toBe(3);
      expect(read).toEqual({ done: true, value: "none" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the focus read of a key press, through nested frames", () => {
  type FakeEl = { tagName: string; id: string; type?: string; child?: FakeFrame | null };
  type FakeFrame = {
    evaluate: (...a: unknown[]) => Promise<unknown>;
    evaluateHandle: (fn: unknown) => Promise<unknown>;
  };
  /** A frame whose evaluated functions run against a document with `hasFocus` and `active`. */
  function frameOf(hasFocus: boolean, active: FakeEl | null, fail?: Error): FakeFrame {
    const el =
      active &&
      Object.assign({}, active, {
        getAttribute: (name: string) => (name === "id" ? active.id : null),
      });
    const run = <T>(fn: (...a: unknown[]) => T, ...args: unknown[]): T => {
      if (fail) throw fail;
      const scope = globalThis as { document?: unknown };
      const had = "document" in scope;
      const own = scope.document;
      scope.document = { hasFocus: () => hasFocus, activeElement: el };
      try {
        return fn(...args);
      } finally {
        if (had) scope.document = own;
        else delete scope.document;
      }
    };
    return {
      evaluate: async (fn, arg) => run(fn as (...a: unknown[]) => unknown, arg),
      evaluateHandle: async (fn) => {
        const got = run(fn as () => FakeEl | null);
        return {
          asElement: () => got && { contentFrame: async () => active?.child ?? null },
          evaluate: async (f: (e: unknown) => unknown) => f(got),
          dispose: async () => {},
        };
      },
    };
  }
  const pageOf = (main: FakeFrame) => ({ mainFrame: () => main, isClosed: () => false }) as unknown as Page;
  const by = (): Deadline => ({ showBy: Date.now() + 5_000, until: Date.now() + 5_000, ms: 5_000 });
  const press = (page: Page) => typesIntoSensitive(page, "browser_press_key", { key: "a" }, by());

  it("finds a password field under a frame whose document says it has no focus", async () => {
    const inner = frameOf(true, { tagName: "INPUT", id: "pw", type: "password" });
    const outer = frameOf(false, { tagName: "IFRAME", id: "inner", child: inner });
    const nest = frameOf(true, { tagName: "IFRAME", id: "outer", child: outer });
    expect(await press(pageOf(nest))).toBe("password");
  });

  it("reads the focused field of a page whose window has no focus", async () => {
    const main = frameOf(false, { tagName: "INPUT", id: "pw", type: "password" });
    expect(await press(pageOf(main))).toBe("password");
  });

  it("refuses as unread when the focused frame cannot be read", async () => {
    const lost = frameOf(true, null, new Error("frame.evaluate: Execution context is not available"));
    const nest = frameOf(true, { tagName: "IFRAME", id: "outer", child: lost });
    const got = await press(pageOf(nest));
    expect(got).toEqual({ unread: "Execution context is not available" });
  });

  it("refuses as unread when the focused frame element has no document", async () => {
    const nest = frameOf(true, { tagName: "IFRAME", id: "outer", child: null });
    expect(await press(pageOf(nest))).toEqual({ unread: "the frame that has the focus has no document" });
  });

  it("finds no field when the page's focus is on its body", async () => {
    expect(await focusedField(pageOf(frameOf(false, { tagName: "BODY", id: "" })), by())).toBe("none");
  });
});
