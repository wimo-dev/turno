/** Splits options from the untouched suffix, including the first `--`. */
export function splitArgs(args: readonly string[]): [options: string[], suffix: string[]] {
  const end = args.indexOf("--");
  return end === -1 ? [[...args], []] : [args.slice(0, end), args.slice(end)];
}
