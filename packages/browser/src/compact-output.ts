import { AGENT_SESSION_VARIABLES, type Io } from "turno-core/cli";

export function takeCompact(args: readonly string[], env: NodeJS.ProcessEnv, tty = false) {
  const argv: string[] = [];
  let mode = env.TURNO_BROWSER_COMPACT ?? "off";
  let source = "TURNO_BROWSER_COMPACT";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      argv.push(...args.slice(i));
      break;
    }
    if (arg === "--compact-output" || arg.startsWith("--compact-output=")) {
      source = "--compact-output";
      mode = arg === source ? (args[++i] ?? "") : arg.slice(source.length + 1);
      if (!["auto", "on", "off"].includes(mode)) break;
    } else argv.push(arg);
  }
  if (!["auto", "on", "off"].includes(mode)) throw new Error(`${source} needs auto, on or off`);
  // Prompt overrides do not mark an agent session.
  const compact =
    mode === "on" ||
    (mode === "auto" &&
      !tty &&
      AGENT_SESSION_VARIABLES.some((name) => {
        const value = env[name];
        return !!value && value !== "0" && value.toLowerCase() !== "false";
      }));
  return { argv, compact };
}

const compactKey = Symbol("compact");
export function compactIo(io: Io): Io {
  const result = { ...io, [compactKey]: true, color: "never" as const };
  return result;
}

export function isCompact(io: Io): boolean {
  return compactKey in io;
}
