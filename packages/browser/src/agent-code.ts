import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserContext, Frame, Page, Request } from "patchright-core";
import { replaceFileSync } from "turno-core/paths";
import { identityStateDir } from "./ids.js";
import { scopeSiteKey } from "./redact.js";
import { routeScope } from "./route-scope.js";

/**
 * What the agent's own code may have left in the browser, for `browser_login` (and a flow that
 * types a value from the secret store), which does not fill a page that code may still reach.
 *
 * A script the agent runs can leave code behind that outlives its call, its document and even
 * the browser: a timer, a listener, a window it opened, a service worker kept in the profile. So
 * a page of an origin where a script tool ran is not filled while this server runs: neither
 * a navigation nor `browser_close` clears it, in any browser context (an isolated one included)
 * and in attach mode alike. The same holds for an origin that loaded something while
 * a route the agent added (`browser_route`) was active, since a route can change what a page
 * loads, and for every origin once the agent ran code in the server process
 * (`browser_run_code_unsafe`), which can add init scripts and routes that turno cannot list.
 * While a route the agent added is active, no page is filled at all. An origin is the frame's
 * own security origin (an about:blank window has its opener's). A frame that does not answer
 * counts with its URL's origin; one with no URL of its own (about:blank, srcdoc) that does not
 * answer while a script runs counts as every origin.
 *
 * The other way round, a route that answers with a body of its own (`ownBody`) is not added
 * where a value went in (`routeRefusal`): whatever its pattern while a page shows a filled
 * document, since such a route can answer any request that page makes, and for this server's life
 * when its pattern can match an address of a site a value went into, since a page of the site can
 * reach the site's other pages.
 *
 * An identity whose Chrome runs on its own profile keeps the origins on disk (`persistTo`):
 * something a script left installed for a site (a service worker) can stay active after the
 * browser restarts, so a later server refuses those origins too, until the person clears the
 * site's data (`clear-site`, `site-data.ts`). What `browser_run_code_unsafe` and an
 * unreadable origin make count everywhere is not kept: it lasts while this server runs.
 *
 * None of this is a guarantee against an agent that runs scripts: an identity policy that turns
 * the script tools off is (`policy.ts`). This is a second defense, and it knows only what this
 * identity's servers saw.
 */
/**
 * A script call let run (`AgentCode.scriptRuns`). `answered` once its caller no longer waits for
 * it (the call watchdog answered, or the client cancelled): the script may still run in the page,
 * but a tab the agent moves to from then on is not one it ran on. `ended` once the call is over:
 * its page is read again. The call's result need not wait for `ended`: a refusal waits for it.
 */
export interface ScriptCall {
  answered(): void;
  ended(): Promise<void>;
}

/** A script call that has not ended: what it may have reached, and whether it still collects it. */
interface RunningScript {
  page: Page | undefined;
  /** Pages that became the current tab, or showed a new document, while it was collecting. */
  moved: Set<Page>;
  collecting: boolean;
  answered: boolean;
  /** What it reaches is kept on disk (`persistTo`): all but an isolated script under consent. */
  keep: boolean;
}

/** Upstream's tab list (`upstream.ts` `UpstreamContext`): every change of current tab goes through it. */
interface TabList {
  _setCurrentTab(tab: { page: Page } | undefined): void;
}

export class AgentCode {
  /** Origins a script tool ran on, or that loaded something while an agent's route was active. */
  private readonly origins = new Set<string>();
  /** The route patterns each session asked for and has not removed. */
  private readonly routes = new Map<string, Set<string>>();
  /** The patterns of the routes with a body of their own each session added and has not removed. */
  private readonly bodyRoutes = new Map<string, Set<string>>();
  /** Sites of the pages a vault or sensitive value went into (`filled`), for this server's life. */
  private readonly filledSites = new Set<string>();
  /** `browser_run_code_unsafe` ran, whatever `everywhere` held before: person steps do not start. */
  private serverCode = false;
  /**
   * `browser_run_code_unsafe` ran, an origin could not be read, or the origins kept on disk
   * could not be read: every page counts.
   */
  private everywhere: "server-code" | "unreadable" | "kept" | undefined;
  /** Where the origins are kept across servers, and the command that clears one (`persistTo`). */
  private kept:
    | {
        file: string;
        clear: (origin: string) => string;
        /** The file could not be read: every origin counts. */
        problem?: string;
        /** The last save failed: a later server may not refuse what this one noted. */
        unsaved?: string;
      }
    | undefined;
  /** A route was active at some point: a context watched only later may have missed a load. */
  private routedOnce = false;
  /** Contexts whose requests are watched; `blind` when watching began after a route was active. */
  private readonly contexts = new WeakMap<BrowserContext, { blind: boolean }>();
  /** Origin reads still running, awaited before a refusal is decided. */
  private readonly reads = new Set<Promise<void>>();
  /** The browser is the person's own Chrome (attach mode): code left there outlives this server. */
  userBrowser = false;
  /**
   * The identity's consent (`consent.ts`): the origins only `browser_evaluate` reached count while
   * this server runs and are not kept on disk, so a later server does not refuse them.
   */
  consent = false;
  /** Origins that count in this server only (`consent`), until something kept reaches them. */
  private readonly unkept = new Set<string>();
  /** browser_login calls that are filling now (`fillStarts`). */
  private fills = 0;
  /** Script tools let run so far (`scriptRuns`), so a fill can tell whether one ran meanwhile. */
  private scriptsRun = 0;
  /** Script calls let run that have not ended yet (`scriptRuns` to `ScriptCall.ended`). */
  private readonly running = new Set<RunningScript>();
  /** Script calls ending: their last notes, awaited before a refusal is decided. */
  private readonly ending = new Set<Promise<void>>();
  /** Tab lists whose changes of current tab are noted while a script call runs. */
  private readonly tabLists = new WeakSet<TabList>();

  /**
   * browser_login starts: until `end`, every script tool is refused (`fillRefusal`), on any page,
   * so a script sent right after it cannot run while values go in. `scriptRan` tells whether one
   * ran since anyway.
   */
  fillStarts(): { scriptRan(): boolean; end(): void } {
    this.fills++;
    const at = this.scriptsRun;
    let ended = false;
    return {
      scriptRan: () => this.scriptsRun !== at,
      end: () => {
        if (ended) return;
        ended = true;
        this.fills--;
      },
    };
  }

  /** Why a script tool does not run now: browser_login is filling a page. */
  fillRefusal(name: string): string | undefined {
    if (this.fills === 0) return undefined;
    return `${name} is refused while browser_login fills a page: a script could read the values as they go in. Call it again once browser_login has returned.`;
  }

  /**
   * Keeps the origins in `file` from now on, and counts the ones an earlier server kept there.
   * `clear` names the command that clears an origin's data and its mark. A file that cannot be
   * read makes every origin count, saying so, until it is fixed or removed.
   */
  persistTo(file: string, clear: (origin: string) => string): void {
    if (this.kept?.file === file) return;
    this.kept = { file, clear };
    let earlier: string[];
    try {
      earlier = readScriptOrigins(file);
    } catch (err) {
      this.kept.problem = (err as Error).message;
      this.everywhere = "kept";
      return;
    }
    // Origins noted before this (none, as no script runs before the browser starts) join them.
    const before = this.origins.size;
    for (const origin of earlier) this.origins.add(origin);
    if (before > 0) this.save();
  }

  /** An origin counts from now on, and is kept on disk when this identity keeps them and `keep`. */
  private flag(origin: string, keep = true): void {
    if (this.origins.has(origin) && !(keep && this.unkept.delete(origin))) return;
    this.origins.add(origin);
    if (keep) this.save();
    else this.unkept.add(origin);
  }

  /**
   * Writes the http(s) origins to the file; any other (a `chrome://` page's) counts in this
   * server only, as no site's page shares it. A failure is said on stderr and in every refusal
   * of this server (`unsaved`), since a later server would not know those origins.
   */
  private save(): void {
    if (!this.kept || this.kept.problem) return;
    try {
      writeScriptOrigins(
        this.kept.file,
        [...this.origins].filter((o) => webOrigin(o) && !this.unkept.has(o)),
      );
      this.kept.unsaved = undefined;
    } catch (err) {
      this.kept.unsaved = `${this.kept.file}: ${(err as Error).message}`;
      process.stderr.write(
        `turno-browser-mcp: could not keep the origins where a script of the agent ran in ${this.kept.unsaved}; a later server will not refuse them\n`,
      );
    }
  }

  /**
   * Watches a browser context: a request loaded while an agent's route is active counts, and so
   * does a document any of its pages shows while a script call runs.
   */
  watch(context: BrowserContext): void {
    if (this.contexts.has(context)) return;
    this.contexts.set(context, { blind: this.routedOnce });
    context.on("request", (request) => {
      if (!this.routing()) return;
      for (const origin of requestOrigins(request)) this.flag(origin);
    });
    const navigations = (page: Page) =>
      page.on("framenavigated", (frame) => {
        const collecting = [...this.running].filter((call) => call.collecting);
        if (!collecting.length) return;
        const o = origin(frame.url());
        if (o)
          this.flag(
            o,
            collecting.some((call) => call.keep),
          );
        for (const call of collecting) call.moved.add(page);
      });
    for (const page of context.pages()) navigations(page);
    context.on("page", navigations);
  }

  /**
   * A script tool is about to run on `page`, the page it was checked on, of `tabs`: its frames'
   * origins count from now on. Resolves once they are read; a frame that goes away while it is
   * read counts as every origin, since it is not known where it went. The script runs on `page`
   * only (the host pins it), but until its caller is answered, a page that becomes the current
   * tab or shows a new document counts too; and until the call `ended`, browser_login fills no
   * page (`refusal`).
   */
  async scriptRuns(name: string, page: Page | undefined, tabs?: TabList): Promise<ScriptCall> {
    this.scriptsRun++;
    const keep = !(this.consent && name === "browser_evaluate");
    const running: RunningScript = { page, moved: new Set(), collecting: true, answered: false, keep };
    this.running.add(running);
    if (tabs) this.watchTabs(tabs);
    let done: Promise<void> | undefined;
    const call: ScriptCall = {
      answered: () => {
        if (!running.collecting) return;
        running.collecting = false;
        running.answered = true;
      },
      ended: () => {
        if (done) return done;
        // Nothing the agent does from here on is the script's.
        running.collecting = false;
        const end = (async () => {
          try {
            for (const p of new Set([...(page ? [page] : []), ...running.moved])) await this.note(p, keep);
          } finally {
            this.running.delete(running);
          }
        })();
        done = end;
        this.ending.add(end);
        void end.finally(() => this.ending.delete(end)).catch(() => {});
        return end;
      },
    };
    if (name === "browser_run_code_unsafe") {
      this.serverCode = true;
      this.everywhere ??= "server-code";
    }
    if (page) {
      this.watch(page.context());
      await this.note(page, keep);
    }
    return call;
  }

  /** The origins of `page`'s frames count from now on (`scriptRuns`). */
  private async note(page: Page, keep: boolean): Promise<void> {
    for (const origin of urlOrigins(page)) this.flag(origin, keep);
    const read: Promise<void> = securityOrigins(page, "unreadable")
      .then((found) => {
        if (found === undefined) this.everywhere ??= "unreadable";
        else for (const origin of found) this.flag(origin, keep);
      })
      .finally(() => this.reads.delete(read));
    this.reads.add(read);
    await read;
  }

  /** A tab that becomes the current one while a script call collects counts (`scriptRuns`). */
  private watchTabs(tabs: TabList): void {
    if (this.tabLists.has(tabs)) return;
    this.tabLists.add(tabs);
    const set = tabs._setCurrentTab.bind(tabs);
    tabs._setCurrentTab = (tab) => {
      set(tab);
      const collecting = [...this.running].filter((call) => call.collecting);
      if (!collecting.length || !tab) return;
      for (const o of urlOrigins(tab.page))
        this.flag(
          o,
          collecting.some((call) => call.keep),
        );
      for (const call of collecting) call.moved.add(tab.page);
    };
  }

  /**
   * A value goes into `page` (the vault guard holds it, or a flow types a value from the secret
   * store): the sites of its frames count as filled from now on, for this server's life. A frame
   * with no URL of its own (about:blank, srcdoc) counts with its security origin once it is read.
   */
  filled(page: Page): void {
    for (const frame of page.frames()) {
      const site = urlSite(frame.url());
      if (site) {
        this.filledSites.add(site);
        continue;
      }
      void Promise.resolve()
        .then(() => frame.evaluate(() => self.origin, undefined, undefined, true))
        .then(
          (origin) => {
            const read = typeof origin === "string" && origin !== "null" ? scopeSiteKey(origin) : undefined;
            if (read) this.filledSites.add(read);
          },
          () => undefined,
        );
    }
  }

  /** A session asks for a route: it counts from now, until a call that removes it succeeds. */
  routeAsked(session: string, pattern: unknown): void {
    if (typeof pattern !== "string") return;
    const own = this.routes.get(session) ?? new Set<string>();
    own.add(pattern);
    this.routes.set(session, own);
    this.routedOnce = true;
  }

  /**
   * Why a route (`args` as `browser_route` takes them) is not added, or undefined. A route with
   * its own body (`ownBody`) is refused when its pattern can match an address of a site a value
   * went into (`filled`), and when it can match any address while a page shows a filled document
   * or a person step is open (`now`), since such a route can answer any request that page makes.
   * The caller notes an allowed route (`routeAsked`, `bodyRouteAsked`) with no await between, so
   * a browser_login that holds a page, or a person step that starts, either way sees the route,
   * or the route sees the page held or the step open.
   */
  routeRefusal(
    args: Record<string, unknown>,
    now: "filled" | "step" | undefined,
    baseURL?: string,
  ): string | undefined {
    if (!ownBody(args) || (!now && this.filledSites.size === 0)) return undefined;
    const pattern = args.pattern;
    const keep =
      typeof args.tool === "string"
        ? ""
        : "A route without a body (a status alone, which blocks the request, or request headers only, which pass it on to the site) is added as before.";
    const scope = typeof pattern === "string" ? routeScope(pattern, baseURL) : undefined;
    const named = typeof pattern === "string" ? JSON.stringify(pattern) : "this pattern";
    const tool = typeof args.tool === "string" ? args.tool : "browser_route";
    const head =
      tool === "browser_route"
        ? `browser_route adds no route with a body of its own for ${named}`
        : `${tool} adds no rule for ${named}`;
    const during = {
      filled:
        "while a page shows a document that holds a value from the vault or a password (filled by browser_login or a flow, or typed by the person in a step)",
      step: "while a person step (browser_request_human) is open, where the person may type a password",
    };
    if (now && (!scope || scope.reachesAny()))
      return `${head} ${during[now]}: such a route can answer any request that page makes${scope ? "" : ", and the pattern could not be read the way Playwright matches it, so it counts as matching every address"}. Nothing was added. Once ${now === "filled" ? "that page has moved on to another document" : "the step has ended"}, a pattern that matches no address of a site that was filled can be routed. ${keep}`;
    if (!scope)
      return `${head}: a value from the vault or a password went into a page in this server, and the pattern could not be read the way Playwright matches it, so it counts as matching every address. Nothing was added. ${keep}`;
    const sites = [...this.filledSites].filter((site) => scope.reachesSite(site));
    if (sites.length)
      return `${head}: a value from the vault or a password went into a page of ${sites.join(", ")} in this server, and the pattern can match an address of that site (any subdomain or port). This holds while this server runs. Nothing was added. ${keep}`;
    return undefined;
  }

  /**
   * Whether a script of the agent counts on `page`, read as `refusal` reads it for browser_login:
   * a script of the agent still runs; every origin counts; or the page is in a context first watched after a route of the agent was
   * active; or a frame's origin, by URL or by its own security origin (an about:blank window
   * counts with the page that opened it), is one a script ran on or that loaded something while a
   * route was active. A frame that goes away while it is read counts. `"unknown"` when it counts
   * only because the origins this identity keeps on disk cannot be read (an origin a script of
   * this server reached is still `"ran"`), `"ran"` for any other reason, and false when it does
   * not. Changes nothing.
   */
  async scriptCountsOn(page: Page): Promise<ScriptCount | false> {
    await Promise.allSettled([...this.ending]);
    await Promise.all([...this.reads]);
    // A script still running (its call may be answered already) may reach any page.
    if (this.running.size > 0) return "ran";
    if (this.everywhere !== undefined && this.everywhere !== "kept") return "ran";
    const watched = this.contexts.get(page.context());
    if (this.routedOnce && (!watched || watched.blind)) return "ran";
    // An origin a script of this server reached is known even when the kept ones cannot be read.
    const unknown = this.everywhere === "kept" ? "unknown" : false;
    if (this.origins.size === 0) return unknown;
    if (urlOrigins(page).some((origin) => this.origins.has(origin))) return "ran";
    const found = await securityOrigins(page, "gone");
    return found === undefined || found.some((origin) => this.origins.has(origin)) ? "ran" : unknown;
  }

  /** A session added a route with a body of its own (`ownBody`): `bodyRouteRefusal` names it. */
  bodyRouteAsked(session: string, pattern: unknown): void {
    if (typeof pattern !== "string") return;
    const own = this.bodyRoutes.get(session) ?? new Set<string>();
    own.add(pattern);
    this.bodyRoutes.set(session, own);
  }

  /**
   * Why `what` (a person step) does not start in this browser, or undefined: once
   * browser_run_code_unsafe ran (`serverCode`), code of the agent can be on every page, where the
   * person may type a password, until this server ends.
   */
  /** browser_run_code_unsafe ran in this server, whatever the agent closed or reloaded since. */
  get codeRan(): boolean {
    return this.serverCode;
  }

  serverCodeRefusal(what: string): string | undefined {
    if (!this.serverCode) return undefined;
    return `${what} starts no step in this browser: browser_run_code_unsafe ran, and code run there can add scripts and routes to every page that this server cannot list, where the person may type a password. Nothing was started. This holds while this server runs, whatever the agent closes or reloads: restart the server, or use another identity, for a step.${
      this.userBrowser
        ? " This is the person's own Chrome, where that code outlives this server too: the person also closes the tabs the agent used or restarts Chrome first."
        : ""
    }`;
  }

  /**
   * Why `what` (a person step) does not start while a route with a body of its own is active that
   * can answer a request of the page (any http(s) address; a pattern that cannot be read counts),
   * or undefined. The message names each such pattern and who can remove it.
   */
  bodyRouteRefusal(what: string, session: string, baseURL?: string): string | undefined {
    const reaching = (patterns: Set<string> | undefined) =>
      [...(patterns ?? [])].filter((pattern) => routeScope(pattern, baseURL)?.reachesAny() ?? true);
    const mine = reaching(this.bodyRoutes.get(session));
    const others = [...this.bodyRoutes.entries()].filter(([s]) => s !== session).flatMap(([, p]) => reaching(p));
    if (!mine.length && !others.length) return undefined;
    const list = (patterns: string[]) => [...new Set(patterns)].map((p) => JSON.stringify(p)).join(", ");
    const remove = [
      ...(mine.length ? [`browser_unroute removes this session's ${list(mine)}`] : []),
      ...(others.length ? [`another session's ${list(others)} go only with that session's browser_unroute`] : []),
    ].join("; ");
    return `${what} does not start while a route added with browser_route answers with a body of its own: it can answer any request of the page where the person may type a password (a rule of browser_route_rewrite counts as one). Nothing was started. Remove it first: ${remove}.`;
  }

  /** A session removed its route `pattern`, or all of its routes. */
  routeRemoved(session: string, pattern: unknown): void {
    if (typeof pattern === "string") this.routes.get(session)?.delete(pattern);
    else this.routes.delete(session);
    if (typeof pattern === "string") this.bodyRoutes.get(session)?.delete(pattern);
    else this.bodyRoutes.delete(session);
  }

  /**
   * Why a vault value is not put into `page`, or undefined when no code of the agent can reach
   * it. `what` names the value ("browser_login", "a value from the secret store").
   */
  async refusal(page: Page, what: string, session: string): Promise<string | undefined> {
    await Promise.allSettled([...this.ending]);
    await Promise.all([...this.reads]);
    const over = [...this.running].find((call) => call.answered);
    if (over)
      return `${what} puts no vault value into a page while a script of the agent is still running: its call was already answered (it ran over its time limit, or it was cancelled), and the script still runs in ${tabUrl(over.page)}. Navigating or closing that tab ends it. Nothing was filled.`;
    if (this.running.size > 0)
      return `${what} puts no vault value into a page while a script of the agent is still running: what it reaches is known only once it returns. Nothing was filled; call it again once the script has returned.`;
    const policy =
      "What protects the vault's values from the agent's scripts is an identity policy that turns the script tools off (evaluate and run_code).";
    // What a server keeps: what makes every page count, and the routes, last while it runs.
    const lasts = `This holds while this server runs, whatever the agent closes or reloads, since such code can outlive its page. ${
      this.userBrowser
        ? "This is the person's own Chrome, where that code outlives this server too: before signing in again, the person also closes this site's tabs or restarts Chrome, and clears this site's data if a script may have registered a service worker."
        : "With an identity that has a persistent profile, something a script left installed for a site, such as a service worker, can stay active after the browser restarts, and a later server does not know about it: the person clears the site's data before signing in again."
    }`;
    // An origin this identity keeps on disk (`persistTo`) lasts until its data is cleared.
    const keptLasts =
      "This holds whatever the agent closes or reloads, and after the browser or this server restarts: such code can outlive its page, and something a script left installed for a site, such as a service worker, can stay active after a restart, so this identity keeps these origins on disk.";
    const after = `${lasts} ${policy}`;
    if (this.everywhere === "kept")
      return `${what} puts no vault value into a page in this browser: the origins where a script of the agent ran, which this identity keeps on disk, cannot be read (${this.kept?.problem}), so every origin counts. Nothing was filled. Fix or remove that file with this identity's servers stopped; removing it forgets those origins. ${policy}`;
    if (this.serverCode)
      return `${what} puts no vault value into a page in this browser: browser_run_code_unsafe ran, and code run there can add scripts and routes to every page that this server cannot list. Nothing was filled. ${after}`;
    if (this.everywhere === "unreadable")
      return `${what} puts no vault value into a page in this browser: a script of the agent ran on a page with a frame whose origin could not be read (one with no URL of its own that did not answer, or one that went away while it was read), so every origin counts. Nothing was filled. ${after}`;
    const active = [...this.routes.entries()].filter(([, own]) => own.size > 0);
    if (active.length) {
      const own = this.routes.get(session);
      const others = active.some(([s]) => s !== session);
      const patterns = [...new Set(active.flatMap(([, p]) => [...p]))].join(", ");
      return `${what} puts no vault value into a page while a route added with browser_route is active (${patterns}): a route can change what the page loads (a rule of browser_route_rewrite counts as one). Nothing was filled. ${own?.size ? "browser_unroute removes this session's routes" : "This session has none"}${others ? "; another session's routes go only with that session's browser_unroute" : ""}. A page loaded while a route was active still counts afterwards.`;
    }
    const watched = this.contexts.get(page.context());
    if (!watched || watched.blind) {
      this.watch(page.context());
      if (this.routedOnce)
        return `${what} puts no vault value into this page: it is in a browser context this server did not watch while a route of the agent was active, so what it loaded is not known. Nothing was filled. ${after}`;
    }
    // Nothing to match yet: no origin is read, so a frame slow to answer refuses nothing.
    if (this.origins.size === 0) return undefined;
    const found = await securityOrigins(page, "gone");
    if (found === undefined)
      return `${what} puts no vault value into this page: the origin of one of its frames could not be read. Nothing was filled; try again once the page has loaded.`;
    const reached = [...new Set([...urlOrigins(page), ...found])].filter((origin) => this.origins.has(origin));
    if (reached.length) {
      // Kept on disk: the origins not reached only by an isolated script under consent.
      const onDisk = this.kept ? reached.filter((o) => !this.unkept.has(o)) : [];
      const clear = this.kept?.clear;
      const how =
        clear && onDisk.length
          ? ` To sign in there again, the person stops this identity's servers and clears the site's data, cookies kept: ${onDisk.map(clear).join("; ")}.`
          : "";
      const unsaved = this.kept?.unsaved
        ? ` This identity could not write them to disk (${this.kept.unsaved}), so a later server will not refuse them; the person clears the site's data before signing in again.`
        : "";
      return `${what} puts no vault value into this page: a script of the agent (browser_evaluate, browser_evaluate_page, browser_run_code_unsafe, or a page loaded while a route it added was active) ran on ${reached.join(", ")}${onDisk.length ? ", in this server or an earlier one of this identity" : ""}. Nothing was filled. ${onDisk.length ? keptLasts : lasts}${unsaved}${how} ${policy}`;
    }
    return undefined;
  }

  private routing(): boolean {
    return [...this.routes.values()].some((own) => own.size > 0);
  }
}

/**
 * Why a script of the agent counts on a page (`AgentCode.scriptCountsOn`): `"unknown"` when the
 * origins the identity keeps on disk cannot be read, so every origin counts; `"ran"` otherwise.
 */
export type ScriptCount = "ran" | "unknown";

/** Where an identity keeps the origins a script of the agent reached (`AgentCode.persistTo`). */
export function scriptOriginsFile(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(identityStateDir(id, env), "script-origins.json");
}

/**
 * The origins kept in `file`, `{"origins": ["https://app.example", ...]}`; none when it does not
 * exist. An entry that is not an http(s) origin is left out, and a later write drops it. A file
 * that cannot be read, is not JSON or holds no `origins` list is an error that names it.
 */
export function readScriptOrigins(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${file} cannot be read: ${(err as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const list = (data as { origins?: unknown } | null)?.origins;
  if (!Array.isArray(list)) throw new Error(`${file} does not hold {"origins": ["https://..."]}`);
  return list.filter((o): o is string => typeof o === "string" && webOrigin(o));
}

/** Whether `text` is an http(s) origin as `URL` writes it, such as `https://app.example:8443`. */
function webOrigin(text: string): boolean {
  return /^https?:/.test(text) && origin(text) === text;
}

/** Writes `origins` to `file` (owner only), or removes it when there are none. */
export function writeScriptOrigins(file: string, origins: Iterable<string>): void {
  const list = [...new Set(origins)].sort();
  if (list.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ origins: list }, null, 2)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/**
 * Why a call is refused for a `url` argument (at any depth: a navigation, a new tab, a batch
 * step; a batch check's `expect.url` and `browser_request_human`'s `until.url`, which only match
 * the page's URL, are not one). With or without a policy: `javascript:` and `vbscript:`, which
 * run code in the page, and a `blob:` URL, content a page created that runs with that page's
 * origin. When the identity's policy turns the script tools off (`scriptsOff`): a `data:` URL
 * that shows a document (`INERT_DATA` lists what is let through), a page the agent writes,
 * scripts included. Without one it opens: its origin is opaque, so it reaches no other page.
 */
export function codeUrlRefusal(name: string, args: unknown, scriptsOff: boolean): string | undefined {
  for (const url of urlArgs(args)) {
    const scheme = schemeOf(url);
    if (scheme === "javascript" || scheme === "vbscript")
      return `${name} does not open a ${scheme}: URL: it runs code in the page instead of loading one. To run a script, use browser_evaluate or browser_evaluate_page if the identity's policy allows it.`;
    if (scheme === "data" && scriptsOff && !inertData(url))
      return `${name} does not open a data: URL that shows a document for this identity: its policy turns the script tools off, and such a page is one the agent writes, scripts included. A data: URL opens with no media type or as plain text, CSV, JSON, PDF, audio, video, or a PNG, JPEG, GIF, WebP, AVIF, BMP or icon image.`;
    if (scheme === "blob")
      return `${name} does not open a blob: URL: it is content a page created, and it runs with that page's origin.`;
  }
  return undefined;
}

/** Media types a `data:` URL may carry without showing a document that runs scripts. */
const INERT_DATA =
  /^(?:text\/plain|text\/csv|application\/json|application\/pdf|audio\/[\w.+-]+|video\/[\w.+-]+|image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon))$/;

/**
 * Whether a `data:` URL shows no document that runs scripts: its media type (before any `;` or
 * the comma, spaces and controls ignored as the browser does) is one of `INERT_DATA`, or empty,
 * which the browser reads as plain text.
 */
function inertData(url: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser strips these too.
  const cleaned = url.replace(/^[\u0000- ]+/, "").replace(/[\t\n\r]/g, "");
  const head = cleaned.slice(cleaned.indexOf(":") + 1).split(",", 1)[0] ?? "";
  const type = (head.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (!cleaned.includes(",")) return false;
  return type === "" || INERT_DATA.test(type);
}

/** The scheme of `url` as a browser reads it: leading spaces and controls, tabs and newlines ignored. */
function schemeOf(url: string): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser strips these too.
  const cleaned = url.replace(/^[\u0000- ]+/, "").replace(/[\t\n\r]/g, "");
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  return match ? match[1]!.toLowerCase() : undefined;
}

function urlArgs(value: unknown, out: string[] = [], parent?: string): string[] {
  if (Array.isArray(value)) for (const v of value) urlArgs(v, out);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      if (k === "url" && typeof v === "string") {
        if (parent !== "expect" && parent !== "until") out.push(v);
      } else urlArgs(v, out, k);
    }
  return out;
}

/** The tab a script runs in, for a refusal: by its address. */
function tabUrl(page: Page | undefined): string {
  try {
    return page && !page.isClosed() ? `the tab at ${page.url()}` : "a tab that is closing";
  } catch {
    return "a tab that is closing";
  }
}

/**
 * Whether a `browser_route` call answers with a body of its own: a `body` that is not empty. With
 * only a `status` it answers with an empty body, which blocks the request; with neither it passes
 * the request on to the site, its request headers changed or not.
 */
export function ownBody(args: Record<string, unknown>): boolean {
  return args.body !== undefined && args.body !== "";
}

/** The site (`scopeSiteKey`) of a URL with an origin of its own. */
function urlSite(url: string): string | undefined {
  const o = origin(url);
  return o ? scopeSiteKey(o) : undefined;
}

function origin(url: string): string | undefined {
  try {
    const o = new URL(url).origin;
    return o === "null" ? undefined : o;
  } catch {
    return undefined;
  }
}

/** The origins of a page's frames as their URLs give them (an about:blank frame gives none). */
function urlOrigins(page: Page): string[] {
  const out = new Set<string>();
  for (const frame of page.frames()) {
    const o = origin(frame.url());
    if (o) out.add(o);
  }
  return [...out];
}

/** How long reading a frame's origin may take; past it the frame's URL decides. */
const ORIGIN_READ_MS = 1000;

/**
 * The origin of a frame that did not answer, from its URL: an http(s): or blob: document's
 * security origin is its URL's, and a data: document's is opaque (null). A frame with no URL
 * of its own (about:blank, srcdoc) can have its opener's or parent's origin: undefined.
 */
function originByUrl(url: string): string | null | undefined {
  const scheme = schemeOf(url);
  if (scheme === "data") return null;
  if (scheme === "http" || scheme === "https" || scheme === "blob") return origin(url);
  return undefined;
}

/**
 * The security origins of a page's frames, read in each frame's isolated world (`self.origin`:
 * an about:blank window has its opener's), or undefined when one cannot be read. A frame that
 * does not answer in time (busy, or paused) counts with its URL's origin when its URL gives it.
 * A frame with an opaque origin reaches no other page and is left out. A frame that goes away
 * while it is read is left out (`gone`), or makes the read fail (`unreadable`).
 */
async function securityOrigins(page: Page, detached: "gone" | "unreadable"): Promise<string[] | undefined> {
  if (page.isClosed()) return [];
  const read = async (frame: Frame): Promise<string | null | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const answer = await Promise.race([
        frame.evaluate(() => self.origin, undefined, undefined, true),
        new Promise<"no answer">((resolve) => {
          timer = setTimeout(() => resolve("no answer"), ORIGIN_READ_MS);
        }),
      ]);
      return answer === "no answer" ? originByUrl(frame.url()) : answer;
    } catch {
      if (frame.isDetached()) return detached === "gone" ? null : undefined;
      return originByUrl(frame.url());
    } finally {
      clearTimeout(timer);
    }
  };
  const origins = await Promise.all(page.frames().map(read));
  if (origins.some((o) => o === undefined)) return undefined;
  return [...new Set(origins.filter((o): o is string => typeof o === "string" && o !== "null"))];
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
