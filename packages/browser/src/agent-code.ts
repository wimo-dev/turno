import type { BrowserContext, Page, Request } from "patchright-core";

/**
 * What the agent's own code may have left in a browser, for `browser_login`, which does not
 * fill a page that code may still reach.
 *
 * A script the agent runs can leave code behind that outlives its call and its document: a
 * timer, a listener, a window it opened, a worker. So `browser_login` refuses to fill a page of an
 * origin where a script tool ran in this browser, and does so until the browser restarts, not
 * until the page navigates. The same holds for a document loaded while a route the agent added
 * (`browser_route`) was active, since a route can change what the page loads, and for every
 * origin once the agent ran code in the server process (`browser_run_code_unsafe`), which can
 * add init scripts and routes that turno cannot list. While a route the agent added is active,
 * no page is filled at all.
 *
 * None of this is a guarantee against an agent that runs scripts: an identity policy that turns
 * the script tools off is (`policy.ts`). This is a second defense.
 */
export class AgentCode {
  private readonly contexts = new WeakMap<BrowserContext, ContextState>();

  /** Starts watching a browser's requests: one loaded while an agent's route is active counts. */
  watch(context: BrowserContext): void {
    if (this.contexts.has(context)) return;
    const state: ContextState = { origins: new Set(), routes: new Map(), serverCode: false };
    this.contexts.set(context, state);
    context.on("request", (request) => {
      if (!routing(state)) return;
      for (const origin of requestOrigins(request)) state.origins.add(origin);
    });
  }

  /** A script tool runs on `page`: the origins of its frames, now, count as reached. */
  scriptRuns(name: string, page: Page | undefined): void {
    if (!page) return;
    const state = this.state(page.context());
    if (name === "browser_run_code_unsafe") state.serverCode = true;
    for (const origin of pageOrigins(page)) state.origins.add(origin);
  }

  /**
   * A route tool's call ended, in `session`: a route counts from when it was asked for (a failed
   * call may have set it in part), and is gone only once a call to remove it succeeded.
   */
  routeCalled(
    context: BrowserContext,
    session: string,
    name: string,
    args: Record<string, unknown>,
    failed: boolean,
  ): void {
    const state = this.state(context);
    const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
    if (name === "browser_route") {
      if (pattern === undefined) return;
      const own = state.routes.get(session) ?? new Set<string>();
      own.add(pattern);
      state.routes.set(session, own);
      return;
    }
    if (name !== "browser_unroute" || failed) return;
    if (pattern === undefined) state.routes.delete(session);
    else state.routes.get(session)?.delete(pattern);
  }

  /** Why `browser_login` does not fill `page`, or undefined when no code of the agent can reach it. */
  refusal(page: Page): string | undefined {
    const state = this.contexts.get(page.context());
    if (!state) return undefined;
    const after =
      "nothing was filled. This holds until the browser restarts (close it with browser_close and open the sign-in page again before any script runs there), or let a person sign in (browser_request_human).";
    if (state.serverCode)
      return `browser_login does not fill a page in this browser: browser_run_code_unsafe ran in it, and code run there can add scripts and routes to every page that this server cannot list; ${after}`;
    const routes = [...state.routes.values()].flatMap((own) => [...own]);
    if (routes.length)
      return `browser_login does not fill a page while a route added with browser_route is active (${[...new Set(routes)].join(", ")}): a route can change what the sign-in page loads. Remove them with browser_unroute; a page loaded while they were active still counts, so this then holds for it until the browser restarts, or let a person sign in (browser_request_human). Nothing was filled.`;
    const reached = pageOrigins(page).filter((origin) => state.origins.has(origin));
    if (reached.length)
      return `browser_login does not fill this page: a script the agent ran (browser_evaluate, browser_run_code_unsafe, or a page loaded through a route it added) reached ${reached.join(", ")} in this browser, and such code can outlive its page; ${after}`;
    return undefined;
  }

  private state(context: BrowserContext): ContextState {
    this.watch(context);
    return this.contexts.get(context)!;
  }
}

interface ContextState {
  /** Origins a script tool ran on, or that loaded something while an agent's route was active. */
  origins: Set<string>;
  /** The route patterns each session added and has not removed. */
  routes: Map<string, Set<string>>;
  /** `browser_run_code_unsafe` ran: anything may have been added. */
  serverCode: boolean;
}

const routing = (state: ContextState) => [...state.routes.values()].some((own) => own.size > 0);

function origin(url: string): string | undefined {
  try {
    const o = new URL(url).origin;
    return o === "null" ? undefined : o;
  } catch {
    return undefined;
  }
}

/** The origins of a page's frames (an about:blank frame has its parent's, already listed). */
function pageOrigins(page: Page): string[] {
  const out = new Set<string>();
  for (const frame of page.frames()) {
    const o = origin(frame.url());
    if (o) out.add(o);
  }
  return [...out];
}

function requestOrigins(request: Request): string[] {
  const out = new Set<string>();
  const own = origin(request.url());
  if (own) out.add(own);
  try {
    const o = origin(request.frame().url());
    if (o) out.add(o);
  } catch {
    // A service worker's request has no frame: its own origin is listed above.
  }
  return [...out];
}
