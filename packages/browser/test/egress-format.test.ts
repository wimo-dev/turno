import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkIdentitySettings, identitySettingsPath, writeIdentitySettings } from "../src/settings.js";
import { AGENT_PROXY } from "../src/cli/identity.js";
import { exitsCommand } from "../src/cli/exits.js";
import { set } from "../src/cli/identity.js";
import { ctx, fakeIo } from "./cli/helpers.js";
import { fakeSecretStore } from "./helpers/fake-secret-store.js";
import { addIdentity } from "../src/identities.js";
import { join } from "node:path";
import { sandbox } from "./helpers/sandbox.js";

const agent = (env: NodeJS.ProcessEnv) => ({ ...env, CLAUDECODE: "1" });

describe("the format numbers", () => {
  it("writes a file that uses egress or shape as format 21", () => {
    const box = sandbox();
    try {
      const s = writeIdentitySettings("work", { egress: { rotation: "round-robin", rows: ["office"] } }, box.env);
      expect(s.version).toBe(21);
      // A one-key patch is what `set --shape` writes: no export to complain about a newer format.
      const t = writeIdentitySettings("other", { shape: { profile: "bench.json" } }, box.env);
      expect(t.version).toBe(21);
    } finally {
      box.cleanup();
    }
  });

  it("leaves a format 20 file at 20 after an unrelated set", () => {
    const box = sandbox();
    try {
      const stamp = "2026-01-01T00:00:00.000Z";
      // A 0.29.0 file: format 20 and a key of format 20 (the window color), untouched by the patch.
      box.write(
        ".local/share/turno/browser/identities/work.json",
        JSON.stringify({ version: 20, timezone: "UTC", windowColor: true, created: stamp, updated: stamp }),
      );
      const s = writeIdentitySettings("work", { locale: "es-MX" }, box.env);
      expect(s.version).toBe(20);
    } finally {
      box.cleanup();
    }
  });

  it("reads a 21 file without the CDP flag and refuses its cdp key by key", () => {
    const box = sandbox();
    try {
      box.write(
        ".local/share/turno/browser/identities/work.json",
        JSON.stringify({
          version: 21,
          cdp: false,
          created: "2026-01-01T00:00:00.000Z",
          updated: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(checkIdentitySettings("work", box.env).problems.join("\n")).toMatch(/unknown key "cdp"/);
      expect(checkIdentitySettings("work", box.env).problems.join("\n")).not.toMatch(/reads up to/);
      expect(readFileSync(identitySettingsPath("work", box.env), "utf8")).toContain("cdp");
    } finally {
      box.cleanup();
    }
  });
});

describe("egress and shape are person-only", () => {
  it("refuses exits add and rm in an agent session", async () => {
    const box = sandbox();
    try {
      const io = fakeIo(agent(box.env));
      await expect(
        exitsCommand(ctx(undefined as never)).run(["add", "office", "--server", "http://192.0.2.10:8080"], io),
      ).rejects.toThrow(/own terminal/);
      await expect(exitsCommand(ctx(undefined as never)).run(["rm", "office"], io)).rejects.toThrow(/own terminal/);
    } finally {
      box.cleanup();
    }
  });

  it("refuses a password in the server URL before anything is stored", async () => {
    const box = sandbox();
    try {
      const io = fakeIo(box.env);
      await expect(
        exitsCommand(ctx(undefined as never)).run(
          ["add", "office", "--server", "http://user:pass@192.0.2.10:8080"],
          io,
        ),
      ).rejects.toThrow(/user name or password in the URL/);
    } finally {
      box.cleanup();
    }
  });
});

describe("no secret leaves", () => {
  it("exits ls --json never shows a keychain item or a value", async () => {
    const box = sandbox();
    try {
      box.write(
        ".local/share/turno/browser/exits.json",
        JSON.stringify({
          version: 1,
          exits: {
            office: { server: "http://192.0.2.10:8080", username: "me", password: "keychain:turno-exit-office" },
          },
        }),
      );
      const io = fakeIo(box.env);
      await exitsCommand(ctx(undefined as never)).run(["ls", "--json"], io);
      const printed = io.lines.join("\n");
      expect(printed).not.toContain("keychain:");
      expect(printed).not.toContain("turno-exit-office");
      expect(printed).toContain('"hasPassword": true');
    } finally {
      box.cleanup();
    }
  });

  it("names the refused keys, not the password", () => {
    expect(AGENT_PROXY).not.toMatch(/pass|keychain/i);
  });
});

describe("the exit's secret item", () => {
  it("validates before storing, so a bad name leaves no item behind", async () => {
    const box = sandbox();
    try {
      const store = fakeSecretStore(box);
      // The item is in the store (as a piped --password-stdin would leave it), and the record is bad.
      store.write("turno-exit-office", "s3cret");
      await expect(
        exitsCommand(ctx(undefined as never)).run(
          ["add", "office", "--server", "http://u:p@192.0.2.10:8080"],
          fakeIo(box.env),
        ),
      ).rejects.toThrow(/user name or password/);
      expect(store.services()).toContain("turno-exit-office"); // untouched by this run
    } finally {
      box.cleanup();
    }
  });

  it("removes the old item when a re-add drops the password", async () => {
    const box = sandbox();
    try {
      const store = fakeSecretStore(box);
      store.write("turno-exit-office", "s3cret");
      box.write(
        ".local/share/turno/browser/exits.json",
        JSON.stringify({
          version: 1,
          exits: {
            office: { server: "http://192.0.2.10:8080", username: "me", password: "keychain:turno-exit-office" },
          },
        }),
      );
      await exitsCommand(ctx(undefined as never)).run(
        ["add", "office", "--server", "http://192.0.2.10:8080", "--username", "me"],
        fakeIo(box.env),
      );
      expect(store.services()).not.toContain("turno-exit-office");
    } finally {
      box.cleanup();
    }
  });
});

describe("r270: the rotation warns when it is set", () => {
  it("prints one line saying the exit changes on each new start and a server keeps it for its later browsers", async () => {
    const box = sandbox();
    try {
      box.write(
        ".local/share/turno/browser/exits.json",
        JSON.stringify({ version: 1, exits: { office: { server: "http://192.0.2.10:8080" } } }),
      );
      addIdentity("work", box.env);
      const real = await import("../src/api.js").then((m) => m.api);
      const io = fakeIo(box.env);
      await set(ctx(real), "work", ["--egress", "rotation=round-robin", "--egress", "row=office"], io);
      const printed = io.lines.join("\n") + io.errors.join("\n");
      expect(printed).toMatch(
        /egress round-robin: this identity's exit changes on each new start \(the first browser of a background server, a hand login, the experimental CDP endpoint\), and a server keeps it for its later browsers/,
      );
      expect(printed).toMatch(/a server keeps it for its later browsers/);
      expect(printed).not.toMatch(/do calls an agent makes/);
    } finally {
      box.cleanup();
    }
  });
});

describe("--password-stdin reads stdin, not stdout", () => {
  it("refuses it only when stdin is a terminal, whatever stdout is", async () => {
    const box = sandbox();
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    // A terminal on stdin is the case that must be refused: nothing waits for EOF there.
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    try {
      const io = fakeIo(box.env) as ReturnType<typeof fakeIo> & { isTty: boolean };
      // The old check looked at stdout (io.isTty): a piped password with a terminal stdout was refused.
      io.isTty = false;
      await expect(
        exitsCommand(ctx(undefined as never)).run(
          ["add", "office", "--server", "http://192.0.2.10:8080", "--username", "me", "--password-stdin"],
          io,
        ),
      ).rejects.toThrow(/no-echo: pipe it instead/);
    } finally {
      if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
      else delete (process.stdin as unknown as { isTTY?: boolean }).isTTY;
      box.cleanup();
    }
  });
});

describe("a bad port with userinfo leaves no password anywhere", () => {
  it("refuses it, writes no catalog and exits ls shows nothing", async () => {
    const box = sandbox();
    try {
      const io = fakeIo(box.env);
      const secret = "Hunter2z";
      await expect(
        exitsCommand(ctx(undefined as never)).run(
          ["add", "office", "--server", `http://me:${secret}@192.0.2.10:99999`],
          io,
        ),
      ).rejects.toThrow(/user name or password in the URL/);
      const file = join(box.home, ".local/share/turno/browser/exits.json");
      const written = existsSync(file) ? readFileSync(file, "utf8") : "";
      expect(written).not.toContain(secret);
      expect(written).not.toContain("@");
      const listing = fakeIo(box.env);
      await exitsCommand(ctx(undefined as never)).run(["ls", "--json"], listing);
      expect((listing.lines.join("\n") + listing.errors.join("\n")).includes(secret)).toBe(false);
    } finally {
      box.cleanup();
    }
  });
});
