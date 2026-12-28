/** Whether the server combines action target reads. The flag wins over the environment. */
export function fastActionsSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_FAST_ACTIONS ?? "").trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}
