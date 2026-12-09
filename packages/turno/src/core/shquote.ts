/** POSIX shell quoting for the one command string a host receives over SSH. */

/** `word` as a single POSIX shell word: always single-quoted, with each `'` written as `'\''`. */
export function quoteSh(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** An argv as one shell command line, every word quoted. */
export function shLine(argv: readonly string[]): string {
  return argv.map(quoteSh).join(" ");
}
