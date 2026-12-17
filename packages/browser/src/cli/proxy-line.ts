import { type Io, type Parsed, fail, needsAnswer, noInputReason, str } from "turno-core/cli";
import { requireSecretStore } from "turno-core/secrets";
import type { Ctx } from "./context.js";
import { terminalInput } from "./vault.js";

const SHAPE =
  "--proxy takes [scheme://]user[:password]@host:port, or host:port without a user; this line reads another way (not repeated here, since it may hold a password)";

/** The parts of `[scheme://][user[:password]@]host[:port]`; http:// when there is no scheme. */
export function parseProxyLine(line: string): { server: string; username?: string; password?: string } {
  const text = line.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text)?.[0];
  const rest = scheme ? text.slice(scheme.length) : text;
  // The last @ ends the sign-in part, so a password may hold @ and :, a user name only @.
  const at = rest.lastIndexOf("@");
  // Only host[:port] after the @: another shape (host:port:user:password) may hold a password, never repeated.
  const hostPort = /^(\[[0-9a-f:.]+\]|[^\s:/@[\]]+)(?::(\d{1,5}))?$/i.exec(rest.slice(at + 1));
  if (!hostPort || Number(hostPort[2] ?? 0) > 65535) fail(SHAPE);
  const server = `${scheme ?? "http://"}${rest.slice(at + 1)}`;
  // Without an @, `word:digits` may be a user and a short password: read as a host and a port, the
  // password would go into identity.json. A host without a dot (other than localhost) is not guessed.
  if (at < 0 && !/^(\[|localhost(:|$)|[^:]*\.)/i.test(rest)) fail(SHAPE);
  if (at < 0) return { server };
  const sign = rest.slice(0, at);
  const colon = sign.indexOf(":");
  const username = colon < 0 ? sign : sign.slice(0, colon);
  if (!username) fail("--proxy needs a user name before the @, like user:password@proxy.example.com:8080");
  return colon < 0 ? { server, username } : { server, username, password: sign.slice(colon + 1) };
}

/**
 * `--proxy <line>` of `set`: the proxy in one line, written as --proxy-server, --proxy-username
 * and --proxy-password would. A password goes to the secret store as `<id>-proxy`, and identity.json
 * keeps only the reference. It never comes from the argument, where the shell history and the
 * process list keep it: `--proxy -` reads the whole line from a hidden prompt (or stdin), and a
 * line with a user and no password asks for the password the same way. Returns what stores the
 * password, for the caller to run once the settings are known to be valid, or undefined.
 */
export async function proxyLine(c: Ctx, id: string, p: Parsed, io: Io): Promise<(() => Promise<void>) | undefined> {
  const given = str(p, "proxy");
  if (given === undefined) return undefined;
  if (["proxy-server", "proxy-username", "proxy-password", "no-proxy"].some((f) => p.values[f] !== undefined))
    fail("--proxy does not go with the other --proxy flags");
  const input = c.deps.input ?? terminalInput;
  const ask = async (prompt: string) => {
    // A password keeps its spaces: only the line break that ends it goes.
    if (!input.isTty()) return (await input.stdin()).replace(/\r?\n$/, "");
    if (noInputReason(io.env))
      needsAnswer(`${c.names.subject}set`, "the value on stdin", { env: io.env, tty: true, program: c.names.program });
    return await input.hidden(prompt);
  };
  if (given !== "-" && parseProxyLine(given).password !== undefined)
    fail(
      "--proxy takes no password in the argument, where the shell history and the process list keep it: pass --proxy - and paste the line at the hidden prompt, or on stdin",
    );
  const parts = parseProxyLine(given === "-" ? await ask("proxy, as user:password@host:port (input hidden): ") : given);
  // The line is the whole proxy: one with no user drops a user name and password saved before.
  Object.assign(p.values, { "proxy-server": parts.server, "proxy-username": "", "proxy-password": "" });
  if (parts.username === undefined) return undefined;
  const password = parts.password ?? (await ask(`password of ${parts.username} at ${parts.server} (input hidden): `));
  if (!password) fail("empty proxy password: nothing changed");
  const item = `${id}-proxy`;
  p.values["proxy-username"] = parts.username;
  p.values["proxy-password"] = `keychain:${item}`;
  return async () => {
    await requireSecretStore(io.env).set(item, password);
  };
}
