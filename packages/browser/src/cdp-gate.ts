import { fail } from "turno-core/cli";

export function cdpEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.TURNO_BROWSER_EXPERIMENTAL_CDP === "1";
}

export function requireCdp(env: NodeJS.ProcessEnv): void {
  if (!cdpEnabled(env)) fail("CDP endpoints are off. Set TURNO_BROWSER_EXPERIMENTAL_CDP=1.");
}

export function hasCdpSetting(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--cdp" || arg.startsWith("--cdp="));
}
