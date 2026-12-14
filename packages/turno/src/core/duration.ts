/**
 * "5h", "90m", "2h30m" to seconds; with `seconds`, a trailing "30s" is allowed too ("1m30s", "90s").
 * Undefined when the text is not a duration.
 */
export function parseDuration(text: string, opts: { seconds?: boolean } = {}): number | undefined {
  const m = (opts.seconds ? /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/ : /^(?:(\d+)h)?(?:(\d+)m)?$/).exec(text.trim());
  if (!m || (!m[1] && !m[2] && !m[3])) return undefined;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}
