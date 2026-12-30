import {
  type Command,
  Exit,
  type Io,
  JSON_FLAG,
  type Sub,
  bool,
  emit,
  fail,
  group,
  jsonOutput,
  parseFlags,
  stdinIsTty,
  str,
  style,
} from "turno-core/cli";
import { secretStore } from "turno-core/secrets";
import { names } from "../names.js";
import { inAgentSession } from "./vault-export.js";
import { type ExitKind, type ExitRecord, type ExitRole, exitRecordProblems, readExits, writeExit } from "../exits.js";
import type { Ctx } from "./context.js";

/**
 * `turno-browser exits add|ls|rm`: the named exits a person declares, which an identity's
 * `egress` rotation then chooses from (`exits.ts`).
 *
 * Only the person declares or removes an exit, from their own terminal: an exit decides where an
 * identity's traffic goes, as a proxy does, and `set --proxy` is refused in an agent session for
 * the same reason. Listing is open to an agent, and it never shows a password, a `keychain:` item
 * or its value.
 */

export const EXITS_JSON = jsonOutput(["version", "exits"]);

const EXAMPLE_STDIN =
  "no-echo: pipe it instead, like: read -rs P; printf '%s' \"$P\" | turno-browser exits add <name> --password-stdin";

const REFUSE_AGENT =
  "an exit decides where the identity's traffic goes: declare or remove it in your own terminal, not in an agent session";

/** The secret store item that holds an exit's password. */
const itemOf = (id: string) => `turno-exit-${id}`;

/** `exits add <name> … [--json]` */
async function add(args: string[], io: Io): Promise<number> {
  if (inAgentSession(io.env)) return fail(REFUSE_AGENT);
  const p = parseFlags(
    args,
    {
      ...JSON_FLAG,
      server: { type: "string" },
      username: { type: "string" },
      "password-stdin": { type: "boolean" },
      country: { type: "string" },
      asn: { type: "string" },
      kind: { type: "string" },
      provider: { type: "string" },
      roles: { type: "string" },
      notes: { type: "string" },
      "no-terms": { type: "boolean" },
    },
    1,
  );
  const id = p.positionals[0];
  if (!id) return fail("exits add needs a name: turno-browser exits add <name> --server <url>");
  const server = str(p, "server");
  if (!server) return fail("--server is required, like --server http://proxy.example.com:8080");
  const kind = str(p, "kind") as ExitKind | undefined;
  const rolesText = str(p, "roles");
  const roles = rolesText
    ? (rolesText
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean) as ExitRole[])
    : undefined;
  const wantsPassword = bool(p, "password-stdin");
  // The password comes in on stdin: check stdin, not stdout, as the other commands do.
  if (wantsPassword && stdinIsTty()) return fail(EXAMPLE_STDIN);
  const record: ExitRecord = {
    server,
    ...(str(p, "username") === undefined ? {} : { username: str(p, "username") }),
    ...(wantsPassword ? { password: `keychain:${itemOf(id)}` } : {}),
    ...(str(p, "country") === undefined ? {} : { country: str(p, "country") }),
    ...(str(p, "asn") === undefined ? {} : { asn: str(p, "asn") }),
    ...(kind === undefined ? {} : { kind }),
    ...(str(p, "provider") === undefined ? {} : { provider: str(p, "provider") }),
    ...(roles === undefined ? {} : { roles }),
    ...(str(p, "notes") === undefined ? {} : { notes: str(p, "notes") }),
    ...(bool(p, "no-terms") ? {} : { termsAcceptedAt: new Date().toISOString() }),
  };
  // The whole record is checked before anything is stored, so a bad name or URL leaves no orphan
  // item in the secret store and no half-written catalog.
  const problems = exitRecordProblems(id, record);
  if (problems.length) return fail(`exit "${id}": ${problems.join("; ")}`);
  let previous: ExitRecord | undefined;
  try {
    previous = readExits(io.env).exits[id];
  } catch (err) {
    return fail((err as Error).message);
  }
  const store = secretStore(io.env);
  if (wantsPassword && !store)
    return fail("this machine has no secret store (macOS Keychain or libsecret) to keep the password in");
  const value = wantsPassword ? await readStdin() : undefined;
  if (wantsPassword && !value) return fail("--password-stdin read nothing");
  // The catalog is written first and the secret after it, so a failed write leaves the old item in
  // place and an item is never orphaned behind a record that was not saved.
  try {
    writeExit(id, record, io.env);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (wantsPassword && value) await store?.set(itemOf(id), value);
  else if (previous?.password?.startsWith("keychain:")) {
    // A re-add without a password no longer uses the old one: the item goes with the reference.
    await store?.remove(previous.password.slice("keychain:".length));
  }
  if (bool(p, "json")) {
    emit(io, p, EXITS_JSON, { version: 1, exits: { [id]: publicExit(record) } });
    return Exit.ok;
  }
  io.out(`Exit "${id}" declared. An identity uses it with: ${names().program} set <id> --egress row=${id}`);
  return Exit.ok;
}

/** Reads stdin with nothing echoed: what `--password-stdin` needs when a person pipes the value. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

/** What `ls` shows: never the password, nor the item that holds it: only whether there is one. */
function publicExit(r: ExitRecord): Record<string, unknown> {
  const { password, ...rest } = r;
  return { ...rest, hasPassword: password !== undefined };
}

/** `exits ls [--json]` */
function list(args: string[], io: Io): number {
  const p = parseFlags(args, { ...JSON_FLAG }, 0);
  let catalog;
  try {
    catalog = readExits(io.env);
  } catch (err) {
    return fail((err as Error).message);
  }
  const entries = Object.entries(catalog.exits);
  if (bool(p, "json")) {
    emit(io, p, EXITS_JSON, {
      version: 1,
      exits: Object.fromEntries(entries.map(([id, r]) => [id, publicExit(r)])),
    });
    return Exit.ok;
  }
  const s = style(io);
  if (entries.length === 0) {
    io.out(`No exit is declared. Declare one with: ${names().program} exits add office --server <url>`);
    return Exit.ok;
  }
  for (const [id, r] of entries) {
    const bits = [r.kind, r.country, r.asn].filter(Boolean).join(" · ");
    io.out(`${id.padEnd(16)} ${r.server}${bits ? s.muted(`  ${bits}`) : ""}`);
  }
  return Exit.ok;
}

/** `exits rm <name> [--json]` */
async function remove(args: string[], io: Io): Promise<number> {
  if (inAgentSession(io.env)) return fail(REFUSE_AGENT);
  const p = parseFlags(args, { ...JSON_FLAG }, 1);
  const id = p.positionals[0];
  if (!id) return fail("exits rm needs a name: turno-browser exits rm <name>");
  try {
    writeExit(id, null, io.env);
  } catch (err) {
    return fail((err as Error).message);
  }
  const store = secretStore(io.env);
  await store?.remove(itemOf(id));
  if (bool(p, "json")) {
    emit(io, p, EXITS_JSON, { version: 1, exits: {} });
    return Exit.ok;
  }
  io.out(`Exit "${id}" removed.`);
  return Exit.ok;
}

/** `exits` as a command with its own sub-commands, so `exits --help` prints them instead of failing. */
export function exitsCommand(c: Ctx): Command {
  const b = c.names.browser;
  const subs: Record<string, Sub> = {
    add: {
      summary: "declare an exit (a named proxy) an identity's egress rotation can choose",
      synopsis:
        "<name> --server <url> [--username <u>] [--password-stdin] [--kind hosting|isp|residential] [--country <CC>] [--asn <asn>] [--roles login,run] [--provider <p>] [--notes <text>] [--json]",
      flags: [
        "--server",
        "--username",
        "--password-stdin",
        "--kind",
        "--country",
        "--asn",
        "--roles",
        "--provider",
        "--notes",
        "--no-terms",
        "--json",
      ],
      json: EXITS_JSON,
      run: (args, io) => add(args, io),
    },
    ls: {
      summary: "the exits declared, without their passwords",
      synopsis: "[--json]",
      flags: ["--json"],
      json: EXITS_JSON,
      run: async (args, io) => list(args, io),
    },
    rm: {
      summary: "remove an exit and the secret store item that held its password",
      synopsis: "<name> [--json]",
      flags: ["--json"],
      json: EXITS_JSON,
      run: (args, io) => remove(args, io),
    },
  };
  return group(`${c.names.subject}exits`, "named exits an identity may leave through", subs, {
    fallback: "ls",
    prefix: `${b} exits`,
    examples: [`${b} exits add office --server http://192.0.2.10:8080 --kind isp --country MX`, `${b} exits ls`],
  });
}
