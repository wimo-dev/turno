import { type Io, group } from "turno-core/cli";
import type { BrowserFunctions } from "../api.js";
import { useNames } from "../names.js";
import { type CliDeps, context, standaloneHost } from "./context.js";
import { doSub } from "./do.js";

/**
 * `turno-browser do <id> <action>` without the other commands. An agent runs it again and again,
 * and the command table (`commands.ts`) reaches the host, the doctor, the vault and the engines,
 * which `do` never uses; this runs the `do` subcommand of a group of its own, so only its own
 * modules load. The result is what `command.run(["do", ...])` of the full table gives.
 */

/** The functions of the api, which `do` does not call: asking for one is a bug in `do`. */
const NO_API = new Proxy(
  {},
  {
    get(_target, name) {
      throw new Error(`internal: api.${String(name)} is not loaded on the do path`);
    },
  },
) as BrowserFunctions;

/** `args` are the words after `do`. */
export async function runDo(args: string[], io: Io, deps: Omit<CliDeps, "api">): Promise<number> {
  const host = standaloneHost();
  useNames(host.names);
  // `do emulate` reads the identity's humanize level through the api, which loads every command.
  const api = args[1] === "emulate" ? (await import("../api.js")).api : NO_API;
  const c = context(host, { ...deps, api });
  const name = c.names.subject.trim() || c.names.program;
  const command = group(
    name,
    `browser identities: ${c.names.browser} <command>`,
    { do: doSub(c) },
    { prefix: c.names.browser },
  );
  return await command.run(["do", ...args], io);
}
