/**
 * What the background server (`background.ts`) and its client (`client.ts`) share. It lives apart
 * so that `turno-browser do`, which only needs the client, does not load the server and the host
 * behind it.
 */

/** Exits after this long without a request, unless the flag or TURNO_BROWSER_BACKGROUND_IDLE says otherwise. */
export const DEFAULT_BACKGROUND_IDLE_MS = 15 * 60_000;

/** The request header a client names the process its session belongs to with (as mcpd's). */
export const OWNER_HEADER = "x-turno-pid";

export const WORKSPACE_CAPABILITY = "io.turno/workspace";

export class BackgroundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackgroundError";
  }
}
