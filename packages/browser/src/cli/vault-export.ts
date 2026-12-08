import { DRY_RUN, type Io, bool, fail, needsAnswer, noInputReason, parseFlags, str, style } from "turno-core/cli";
import { tildify } from "turno-core/paths";
import { MIN_PASSPHRASE } from "../sealed.js";
import type { Ctx, VaultInput } from "./context.js";
import { ids } from "./vault.js";

/**
 * `vault passkey export`: a site's passkeys out of the vault, for a password manager. A command
 * for a person only: no MCP tool reaches it. The password of a Bitwarden export comes from a
 * hidden prompt or the first line of stdin (`--password-stdin`), never from a flag or the
 * environment, and nothing here prints a key or a password: only paths and labels.
 */

/** How many times export asks for the password on a terminal before it gives up. */
const PASSWORD_TRIES = 3;

interface PasswordSource {
  /** `--password-stdin`: the first line of stdin. */
  fromStdin: boolean;
  /** Export: the length rule and a second entry. Import: one entry. */
  confirm: boolean;
  /** The command, for the refusals (`vault passkey export`). */
  command: string;
}

/**
 * Refuses before anything is read when the password cannot be asked: no terminal without
 * `--password-stdin`, and a terminal where nobody may answer (--no-input, an agent session).
 */
function checkPasswordInput(c: Ctx, io: Io, input: VaultInput, source: PasswordSource): void {
  if (source.fromStdin) return;
  const command = `${c.names.subject}${source.command}`;
  if (!input.isTty())
    fail(
      `${command} asks for the password on a terminal; without one, give it on the first line of stdin with --password-stdin`,
    );
  if (noInputReason(io.env))
    needsAnswer(command, "--password-stdin (the password on the first line of stdin)", {
      env: io.env,
      tty: true,
      program: c.names.program,
    });
}

/**
 * The password of a Bitwarden export. With `--password-stdin`, the first line of stdin, read
 * once. Otherwise a hidden prompt on a terminal: once on import, and on export with the length
 * rule up front, asked twice and again (a few times) when it is too short or the entries differ.
 */
export async function exportPassword(c: Ctx, io: Io, input: VaultInput, source: PasswordSource): Promise<string> {
  checkPasswordInput(c, io, input, source);
  const short = `the export password needs at least ${MIN_PASSPHRASE} characters`;
  if (source.fromStdin) {
    const line = (await input.stdin()).split(/\r?\n/)[0] ?? "";
    if (source.confirm && line.length < MIN_PASSPHRASE)
      return fail(`${short} (the first line of stdin); nothing was written`);
    if (!line) return fail("the password on the first line of stdin is empty");
    return line;
  }
  if (!source.confirm) return await input.hidden("Password of the export (input hidden): ");
  for (let tries = 1; ; tries++) {
    const first = await input.hidden(`Export password, ${MIN_PASSPHRASE} characters or more (input hidden): `);
    let problem = short;
    if (first.length >= MIN_PASSPHRASE) {
      if ((await input.hidden("Export password again: ")) === first) return first;
      problem = "the passwords differ";
    }
    if (tries >= PASSWORD_TRIES) return fail(`${problem}; nothing was written`);
    io.err(`${problem}; try again`);
  }
}

export const PASSKEY_EXPORT_FLAGS = {
  label: { type: "string" },
  all: { type: "boolean" },
  format: { type: "string" },
  to: { type: "string" },
  "with-password": { type: "boolean" },
  "password-stdin": { type: "boolean" },
  plaintext: { type: "boolean" },
  ...DRY_RUN,
} as const;

export const PASSKEY_EXPORT_SYNOPSIS =
  "<identity> <site> (--label <label> | --all) --format bitwarden|keepassxc --to <path> [--with-password] [--password-stdin] [--plaintext] [--dry-run]";

export async function passkeyExport(c: Ctx, args: string[], io: Io, input: VaultInput): Promise<number> {
  const p = parseFlags(args, PASSKEY_EXPORT_FLAGS, 2);
  const [id, site] = ids(c, io, p.positionals, 2, `passkey export ${PASSKEY_EXPORT_SYNOPSIS}`);
  const label = str(p, "label");
  const all = bool(p, "all");
  const format = str(p, "format");
  const to = str(p, "to");
  const fromStdin = bool(p, "password-stdin");
  if (!label === !all) return fail("give either --label <label> (see vault passkey list) or --all");
  if (format !== "bitwarden" && format !== "keepassxc") return fail("give --format bitwarden or --format keepassxc");
  if (!to)
    return fail(
      format === "bitwarden"
        ? "give the file to write with --to <file>"
        : "give the folder the .passkey files go to with --to <folder>",
    );
  if (format === "keepassxc" && (fromStdin || bool(p, "with-password")))
    return fail(
      "--with-password and --password-stdin are for bitwarden: a KeePassXC passkey file holds no password and has no encryption",
    );
  if (format === "bitwarden" && bool(p, "plaintext"))
    return fail("--plaintext is for keepassxc: a bitwarden export is always password-protected");
  const which = all ? { all: true as const } : { label: label! };
  const what = all ? "the passkeys" : `the passkey "${label}"`;
  if (bool(p, "dry-run")) {
    io.out(
      `(dry run) would export ${what} of ${site} in browser identity "${id}" to ${to} (${format === "bitwarden" ? "a password-protected Bitwarden export" : "KeePassXC .passkey files, in the clear"})`,
    );
    return 0;
  }
  const source: PasswordSource = { fromStdin, confirm: true, command: "vault passkey export" };
  if (format === "bitwarden") checkPasswordInput(c, io, input, source);
  else if (!bool(p, "plaintext")) {
    // KeePassXC's format has no encryption: a person agrees to keys in the clear first.
    if (!c.deps.interactive(io))
      needsAnswer(
        `${c.names.subject}vault passkey export --format keepassxc (private keys in the clear)`,
        "--plaintext",
        {
          env: io.env,
          program: c.names.program,
        },
      );
    const question = `KeePassXC's .passkey files hold the private keys in the clear. Write ${what} of ${site} to ${to}? [y/N] `;
    if (!(await c.deps.confirm(question, io))) {
      io.out("nothing exported");
      return 1;
    }
  }
  const done = await c.api.vaultExportPasskeys(id!, site!, {
    which,
    format,
    to,
    withPassword: bool(p, "with-password"),
    ...(format === "bitwarden" ? { password: () => exportPassword(c, io, input, source) } : {}),
    env: io.env,
  });
  for (const k of done.exported) io.out(`exported "${k.label}" (relying party ${k.rpId})`);
  if (done.revoked.length)
    io.out(
      `left out ${done.revoked.map((l) => `"${l}"`).join(", ")}: revoked by the site (name one with --label to export it)`,
    );
  const files = done.files.map((f) => tildify(f, io.env));
  if (format === "bitwarden") {
    io.out(`wrote ${files[0]}: a password-protected Bitwarden export, one login item per passkey`);
    if (done.password === false) io.out(`${site} holds no password in the vault, so the items hold none`);
    else if (done.password) io.out("the items hold the site's password too");
    io.out('Import it with the Bitwarden import, format "Bitwarden (json)", and its password.');
  } else {
    for (const f of files) io.out(`wrote ${f}`);
    io.out("Import each file with KeePassXC's passkey import.");
  }
  const one = files.length === 1;
  const holds = `${one ? "The file holds" : "The files hold"} the private keys${format === "bitwarden" ? ", under its password" : " in the clear"}`;
  io.out(style(io).note("warn", `${holds}: delete ${one ? "it" : "them"} once imported.`));
  io.out(
    `Both copies now sign in: the vault's and the password manager's. Some sites watch a passkey's sign count and may flag a clone when the two copies diverge; to move a passkey, remove it from the vault once the other copy works (${c.names.browser} vault passkey rm ${id} ${site} --label <label>).`,
  );
  return 0;
}
