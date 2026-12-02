/**
 * `turno mcp add`: one server into mcp.toml from the command line, then a sync. `turno browser
 * serve` writes an identity's block through the same path (`writeServer`), so both are recorded
 * in one journal with the sync that follows, and one `turno undo` takes everything back.
 */
import { existsSync, readFileSync } from "node:fs";
import { parse, stringify } from "smol-toml";
import { isValidProfileName, loadConfig } from "../../core/config.js";
import { Journal } from "../../core/journal.js";
import { isValidServerName, parseManifest } from "../../core/manifest.js";
import { paths, tildify } from "../../core/paths.js";
import { listProfiles } from "../../core/profiles.js";
import { DRY_RUN, FORCE, type FlagSpec, type Parsed, bool, parseFlags, str } from "../args.js";
import { highlightToml } from "../highlight.js";
import { nextStep } from "../hints.js";
import { type Io, CliError, colors, fail, paint } from "../io.js";
import type { SyncOptions } from "./mcp.js";

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);

/** The flags `add` and `browser serve` share: where the server goes, and what happens after. */
export const WRITE_FLAGS: FlagSpec = {
  profile: { type: "string", multiple: true },
  "no-sync": { type: "boolean" },
  ...FORCE,
  ...DRY_RUN,
};

export const ADD_FLAGS: FlagSpec = {
  url: { type: "string" },
  header: { type: "string", multiple: true },
  env: { type: "string", multiple: true },
  scope: { type: "string" },
  oauth: { type: "boolean" },
  "move-secrets": { type: "boolean" },
  ...WRITE_FLAGS,
};

export const ADD_SYNOPSIS =
  "<name> [--profile <p>]... [--env K=V]... [--scope <s>] -- <command> [args...] | <name> --url <url> [--header K=V]... [--oauth]";

export const ADD_DETAILS = `Adds one server to mcp.toml, then runs turno mcp sync so your profiles get it.
A local server runs the command after --, with --env for its environment and
--scope for how many processes mcpd starts (shared, project or session; guessed
from the command when not given). A remote server takes --url, --header for its
headers and --oauth when mcpd should log in for it (then: turno mcp login <name>).

Secrets follow turno mcp import: a value may be a keychain:<item> or env:<NAME>
reference; a literal token in --env or --header is kept as written with a
warning, and --move-secrets stores it in the secret store and writes the
reference instead. The printed block never shows a secret.

--profile (repeatable) serves it only to those profiles; every profile by default.
A server already in mcp.toml is kept unless --force replaces it (the change is
shown first). --dry-run prints the block and the sync plan and writes nothing;
--no-sync writes mcp.toml only. Undo it all with the turno undo line it prints.`;

/** `K=V` pairs of a repeatable flag; the last of a key wins. */
function pairs(values: readonly string[], flag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values) {
    const at = v.indexOf("=");
    if (at < 1) fail(`--${flag} ${v}: use KEY=VALUE`);
    out[v.slice(0, at)] = v.slice(at + 1);
  }
  return out;
}

function list(p: Parsed, name: string): string[] {
  return (p.values[name] as string[] | undefined) ?? [];
}

/** Literal secrets in a server table, masked so the block can be printed (env, headers, args, url). */
async function maskedTable(table: Table): Promise<Table> {
  const { argSecrets, isSecretValue, maskSecret, urlSecrets } = await import("../../mcpd/importer.js");
  const scrub = (t: Table): Table => {
    const next: Table = { ...t };
    for (const key of ["env", "headers"]) {
      const m = t[key];
      if (isTable(m))
        next[key] = Object.fromEntries(
          Object.entries(m).map(([k, v]) => [k, typeof v === "string" && isSecretValue(k, v) ? maskSecret(v) : v]),
        );
    }
    if (Array.isArray(t.args)) {
      const args = t.args.map(String);
      const found = argSecrets(args);
      next.args = args.map((a) => found.reduce((s, f) => s.split(f).join(maskSecret(f)), a));
    }
    if (typeof t.url === "string") {
      let url = t.url;
      for (const f of urlSecrets(url))
        url = url.split(f).join(maskSecret(f)).split(encodeURIComponent(f)).join(maskSecret(f));
      next.url = url;
    }
    if (isTable(t.variant))
      next.variant = Object.fromEntries(Object.entries(t.variant).map(([k, v]) => [k, isTable(v) ? scrub(v) : v]));
    return next;
  };
  return scrub(table);
}

/** `[server.<name>]` as mcp.toml text. */
function blockOf(name: string, table: Table): string {
  return `${stringify({ server: { [name]: table } })}\n`;
}

/** A line diff of two texts: "  " kept, "- " removed, "+ " added (longest common subsequence). */
function lineDiff(before: string, after: string): string[] {
  const a = before.trimEnd().split("\n");
  const b = after.trimEnd().split("\n");
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i++]}`);
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  while (i < n) out.push(`- ${a[i++]}`);
  while (j < m) out.push(`+ ${b[j++]}`);
  return out;
}

/** Profiles given with --profile: checked, with a warning for names that are not profiles yet. */
export function profilesFlag(p: Parsed, io: Io): string[] | undefined {
  const given = list(p, "profile").flatMap((v) => v.split(",").map((s) => s.trim()));
  if (!given.length) return undefined;
  for (const name of given) if (name !== "*" && !isValidProfileName(name)) fail(`invalid profile name "${name}"`);
  let known: string[] = [];
  try {
    known = listProfiles(loadConfig(io.env), io.env);
  } catch {
    return given;
  }
  const unknown = given.filter((n) => n !== "*" && !known.includes(n));
  if (unknown.length)
    io.err(
      `${paint(io, "warning", "33")}: no profile ${unknown.join(", ")} yet; the server reaches it once it exists (turno profile list shows them)`,
    );
  return given.includes("*") ? ["*"] : given;
}

export interface WriteDeps {
  /** turno mcp sync; tests pass a stub. */
  sync?: (io: Io, opts: SyncOptions) => Promise<{ changed: number; skipped: number }>;
  /** The command name of an npm package (npm view); tests pass a stub. */
  binOf?: (pkg: string) => Promise<string | undefined>;
}

interface ServerWrite {
  name: string;
  /** `[server.<name>]` as mcp.toml text: it is appended as written, comments included. */
  block: string;
  /** The block as printed, without secret values (default: `block`). */
  shown?: string;
  /** Secrets to store before mcp.toml names them (`--move-secrets`). */
  secrets?: { where: string; service: string; value: string }[];
  /** The journal's name, as `turno undo` lists it. */
  command: string;
  force: boolean;
  dryRun: boolean;
  sync: boolean;
}

/**
 * Write one server into mcp.toml and sync, in one journal. A server already there is refused
 * unless `force`, which shows the change and replaces its tables.
 */
export async function writeServer(io: Io, w: ServerWrite, deps: WriteDeps = {}): Promise<number> {
  const file = paths(io.env).mcpFile;
  const shownFile = tildify(file, io.env);
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const current = parseManifest(existing, file).servers;
  const { removeServer } = await import("../../mcpd/share.js");
  let base = existing;
  let before: string | undefined;
  if (current[w.name]) {
    if (!w.force)
      fail(
        `[server.${w.name}] is already in ${shownFile}; --force replaces it (with --dry-run it shows the change and writes nothing)`,
      );
    const raw = (parse(existing) as { server?: Table }).server?.[w.name];
    before = blockOf(w.name, await maskedTable(isTable(raw) ? raw : {}));
    const without = removeServer(existing, w.name);
    if (without === undefined)
      throw new CliError(
        `cannot replace [server.${w.name}] in ${shownFile} (it is not a table of its own); edit it by hand`,
      );
    base = without;
  }
  const trimmed = base.replace(/\s+$/, "");
  const text = `${trimmed}${trimmed ? "\n\n" : ""}${w.block.trimEnd()}\n`;
  let manifest: ReturnType<typeof parseManifest>;
  try {
    manifest = parseManifest(text, file); // never write something mcpd cannot read back
  } catch (err) {
    throw new CliError((err as Error).message);
  }
  const shown = (w.shown ?? w.block).trimEnd();
  const verb = before ? (w.dryRun ? "would replace" : "replacing") : w.dryRun ? "would add" : "adding";
  io.out(`${verb} [server.${w.name}] ${before ? "in" : "to"} ${shownFile}:`);
  if (before) {
    for (const l of lineDiff(before, shown))
      io.out(l.startsWith("- ") ? paint(io, l, "31") : l.startsWith("+ ") ? paint(io, l, "32") : l);
  } else io.out(colors(io) ? highlightToml(shown) : shown);
  const journal = new Journal(io.env, w.command, w.dryRun);
  if (w.dryRun) {
    for (const s of w.secrets ?? []) io.err(`  would move ${s.where} to keychain:${s.service}`);
  } else {
    const { storeKeychainSecret } = await import("../../core/secrets.js");
    for (const s of w.secrets ?? []) {
      await storeKeychainSecret(s.service, s.value, io.env);
      io.err(`  moved ${s.where} to keychain:${s.service}`);
    }
    journal.write(file, text, 0o600);
  }
  let skipped = 0;
  if (w.sync) {
    io.out("");
    const sync = deps.sync ?? (await import("./mcp.js")).syncProfiles;
    ({ skipped } = await sync(io, { dryRun: w.dryRun, journal, manifest }));
  }
  const { importNextSteps } = await import("./mcp-share.js");
  const steps = importNextSteps(text, [w.name]).filter((s) => w.sync === false || !s.startsWith("turno mcp sync"));
  if (skipped) steps.push("turno mcp sync once the open sessions end (or turno mcp sync --force now)");
  if (w.dryRun) io.err("Nothing written (--dry-run).");
  else {
    const hint = journal.hint();
    if (hint) io.out(hint);
  }
  nextStep(io, steps);
  return 0;
}

/** `turno mcp add <name> ... -- <command> [args...]` or `turno mcp add <name> --url <url> ...`. */
export async function add(args: string[], io: Io, deps: WriteDeps = {}): Promise<number> {
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  const command = end < 0 ? [] : args.slice(end + 1);
  const p = parseFlags(own, ADD_FLAGS, 1);
  const name = p.positionals[0];
  if (!name) fail(`usage: turno mcp add ${ADD_SYNOPSIS}`);
  if (!isValidServerName(name))
    fail(`invalid server name "${name}": start with a letter or digit, then letters, digits, "_", "." or "-"`);
  const url = str(p, "url");
  const remote = url !== undefined;
  if (remote && command.length) fail("give either --url or a command after --, not both");
  if (!remote && !command[0])
    fail(`a server needs a command after -- or --url (turno mcp add ${name} -- <command> [args...])`);
  const misplaced = remote
    ? ["env", "scope"].filter((f) => p.values[f] !== undefined)
    : ["header", "oauth"].filter((f) => p.values[f] !== undefined);
  if (misplaced.length)
    fail(`--${misplaced.join(" and --")} ${misplaced.length > 1 ? "are" : "is"} for ${remote ? "a command" : "--url"}`);
  if (remote && !/^https?:\/\/[^\s/]+\S*$/i.test(url)) fail(`--url must be an http:// or https:// address: ${url}`);
  const scope = str(p, "scope");
  if (scope !== undefined && !["shared", "project", "session"].includes(scope))
    fail("--scope must be shared, project or session");
  const profiles = profilesFlag(p, io);
  const dryRun = bool(p, "dry-run");
  const moveSecrets = bool(p, "move-secrets");

  // The same conversion as turno mcp import: secrets, ${VAR} references, npx packages, scope.
  const entry: Table = remote
    ? { url, ...(list(p, "header").length ? { headers: pairs(list(p, "header"), "header") } : {}) }
    : {
        command: command[0],
        args: command.slice(1),
        ...(list(p, "env").length ? { env: pairs(list(p, "env"), "env") } : {}),
      };
  const { importServers } = await import("../../mcpd/importer.js");
  const { binOf } = await import("./mcp.js");
  const report = await importServers(
    { [name]: entry },
    dryRun ? { moveSecrets } : { moveSecrets, binOf: deps.binOf ?? ((pkg) => binOf(io, pkg)) },
  );
  const table = (parse(report.toml) as { server: Record<string, Table> }).server[name]!;
  if (scope) table.scope = scope;
  if (profiles) table.profiles = profiles;
  if (bool(p, "oauth")) table.auth = "oauth";
  const notes = report.notes.filter(
    (n) =>
      !(scope && n.startsWith(`${name}: scope `)) &&
      n !== "remote servers are checked for OAuth when written" &&
      !(bool(p, "oauth") && n.startsWith(`${name}: remote, written directly`)),
  );
  for (const n of notes) io.err(`  ${n}`);
  if (report.literalSecrets.length)
    io.err(
      `  ${paint(io, "warning", "33")}: literal secrets kept in mcp.toml (${report.literalSecrets.join(", ")}); add --move-secrets to store them in the secret store`,
    );
  return writeServer(
    io,
    {
      name,
      block: blockOf(name, table),
      shown: blockOf(name, await maskedTable(table)),
      secrets: report.secrets,
      command: `mcp add ${name}`,
      force: bool(p, "force"),
      dryRun,
      sync: !bool(p, "no-sync"),
    },
    deps,
  );
}
