import type { BrowserContext, Page, Request, Route } from "patchright-core";
import { siteKey } from "./health.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

export const REWRITE_TOOL = "browser_route_rewrite";
/** A rule's route handler, and its line in browser_route_list: what it changes and its counts. */
export type RewriteHandler = ((route: Route) => Promise<void>) & { line?: () => string };
/** Request headers a rule never sets or removes. */
const KEPT_HEADERS = new Set(["cookie", "authorization", "proxy-authorization", "host"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/; // a header name (RFC 9110)
type Rule = { url?: string; headers?: Record<string, string | null>; body?: string | { find: string; with: string }[] };

/** From the host: why no rule (engine, attach mode), the session's rules, the route guards, then the pace first again. */
export interface RewriteAccess {
  refused?: string;
  context: BrowserContext;
  rules: Map<string, RewriteHandler>;
  /** True when `text` holds a value of the vault, or one browser_login filled, in a form the redactor reads. */
  carries(text: string): boolean;
  /** True for a page of the session (any page when tabs are not shared). */
  owns(page: Page | undefined): boolean;
  fallsThrough?(handler: unknown, request: Request): boolean;
  admit(pattern: string): Promise<string | undefined>;
  added(): Promise<void>;
  /** The pace's budgets of `to` no URL the request paid for matched: why it may not go, if so (`PaceRoute.charge`). */
  charge(request: Request, to: string, go: () => void): Promise<string | undefined>;
}

/** Every rule's handler, on any context and of any session. */
const rewriting = new WeakSet<RewriteHandler>();

type Listed = { handler: unknown; matches(url: string): boolean };

/** A context's routes in the order Playwright runs them (its private `_routes`), or none when it no longer reads so. */
function routesOf(context: BrowserContext): Listed[] | undefined {
  const routes: unknown = (context as unknown as { _routes?: unknown })._routes;
  const listed = (r: unknown): r is Listed =>
    typeof r === "object" && r !== null && "handler" in r && typeof (r as Listed).matches === "function";
  return Array.isArray(routes) && routes.every(listed) ? routes : undefined;
}

/**
 * Whether the first route after `handler` that matches `url` is a rule, which takes the request on
 * and charges it: Playwright runs a context's routes in that order (the one added last first), each
 * matched against the URL as the routes before it left it. Skip header-only routes and routes
 * for a different resource type, which forward the request to the next match.
 * Not covered: a rule removed after this check
 * and before its turn, which Playwright then skips, lets the request go uncharged by its new URL.
 */
function takenOn(access: RewriteAccess, handler: RewriteHandler, url: string, request: Request): boolean {
  const routes = routesOf(access.context) ?? [];
  const at = routes.findIndex((r) => r.handler === handler);
  const next =
    at < 0 ? undefined : routes.slice(at + 1).find((r) => r.matches(url) && !access.fallsThrough?.(r.handler, request));
  return next !== undefined && rewriting.has(next.handler as RewriteHandler);
}

/** Why the request at `from` goes on unchanged instead of to `to`: not an address, another site, or https dropped. */
function urlProblem(from: string, to: string): string | undefined {
  const [a, b] = [URL.parse(from), URL.parse(to)];
  if (!a || !b) return "not an address";
  if (siteKey(a.hostname) !== siteKey(b.hostname)) return "another site";
  return a.protocol === "https:" && b.protocol !== "https:" ? "https dropped" : undefined;
}

/** Why a rule is refused before it is added: a header Chrome would not send or a kept one, nothing to change, or a URL refused as below. */
function ruleProblem(pattern: string, { url, headers = {}, body }: Rule): string | undefined {
  const names = Object.keys(headers);
  const name = names.find((h) => !TOKEN.test(h));
  if (name !== undefined) return `request.headers: ${JSON.stringify(name)} is not a header name`;
  if (Object.values(headers).some((v) => v !== null && /[\r\n\0]/.test(v)))
    return "request.headers: a value holds a line break or NUL";
  if (new Set(names.map((h) => h.toLowerCase())).size < names.length) return "request.headers names a header twice";
  const kept = names.filter((h) => KEPT_HEADERS.has(h.toLowerCase()));
  if (kept.length) return `browser_route_rewrite never sets or removes ${kept.join(", ")}`;
  if (url === undefined) return names.length || body !== undefined ? undefined : "request needs url, headers or body";
  return urlRuleProblem(pattern, url);
}

/** Why `url` is refused: not an http(s) address, a user or password in it (Chrome would keep sending them), or, for a pattern with a fixed origin, another site. */
function urlRuleProblem(pattern: string, url: string): string | undefined {
  const to = URL.parse(url);
  if (!to || !/^https?:$/.test(to.protocol)) return "request.url must be an http(s) address";
  if (to.username || to.password) return "request.url takes no user name or password";
  const origin = /^https?:\/\/[^/*?]+/i.exec(pattern)?.[0];
  const cross = origin ? urlProblem(origin, url) : undefined;
  return cross ? `request.url is refused: ${cross} (from ${origin})` : undefined;
}

/** Why a request was not rewritten as the rule says, as browser_route_list counts it. */
const WHY = {
  carried: "unchanged (a vault value)",
  site: "unchanged (another site or https dropped)",
  body: "with its body as it was (binary, or nothing to replace)",
  failed: "unchanged (the rule failed on it)",
} as const;

/** The body as UTF-8 text, or undefined when it is not (a binary body is never edited). */
function textOf(raw: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return undefined;
  }
}

function rewriteSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: REWRITE_TOOL,
    title: "Rewrite matching requests",
    description:
      "Change the requests a URL pattern matches, inside the browser: the URL (same site only, never from https to http), request headers (null removes one; never Cookie, Authorization, Proxy-Authorization or Host) and the POST body (whole, or find/with replacements in a text body). A request that carries a vault value goes on unchanged. browser_route_list lists rules with their counts; browser_unroute removes them.",
    inputSchema: z.object({
      pattern: z.string().min(1, "pattern is empty").describe('URL pattern, as browser_route takes it ("**/api/**")'),
      request: z.object({
        url: z.string().optional().describe("The address to send it to instead, on the same site"),
        headers: z
          .record(z.string(), z.union([z.string(), z.null()]))
          .optional()
          .describe("Headers to set (null removes)"),
        body: z
          .union([z.string(), z.array(z.object({ find: z.string().min(1, "find is empty"), with: z.string() })).min(1)])
          .optional()
          .describe("The new body, or replacements in it"),
      }),
    }),
    type: "action",
  };
}

export function routeRewriteTool(): TurnoTool {
  let schema: ToolSchema | undefined;
  return {
    capability: "network",
    get schema() {
      schema ??= rewriteSchema();
      return schema;
    },
    async handle(context, params) {
      const [a, pattern, rule] = [context.rewrite, String(params.pattern), params.request as Rule];
      const problem =
        !a || a.refused ? (a?.refused ?? "no browser") : (ruleProblem(pattern, rule) ?? (await a.admit(pattern)));
      const said = /Nothing was added\./.test(String(problem)) ? problem : `${problem}. Nothing was added.`;
      if (problem || !a) return { content: [{ type: "text", text: `### Error\n${said}` }], isError: true };
      // A request that carries a vault value, or whose new URL would leave its site or https, goes on unchanged,
      // as does one the rule fails on; a body edit applies only to a text body it finds something in.
      const n = new Map([["rewritten", 0]]);
      const count = (why: string) => n.set(why, (n.get(why) ?? 0) + 1);
      const handler: RewriteHandler = async (route) => {
        const request = route.request();
        // The URL the request leaves with pays its budgets (paced by its own URL first), unless a rule
        // after this one takes it on: a URL it only passes through between rules is never charged.
        const go = async (to?: { url: string; headers: Record<string, string>; postData?: string }, failed = false) => {
          const out = to?.url ?? request.url();
          let sent: Promise<void> | undefined;
          const send = () => {
            sent = route.fallback(to);
          };
          if ((failed || !takenOn(a, handler, out, request)) && (await a.charge(request, out, send)) !== undefined) {
            await route.abort("aborted").catch(() => {});
            return false;
          }
          await (sent ?? route.fallback(to));
          return true;
        };
        try {
          // Only the session's own tabs (a service worker's request has none); another session's go on as they are.
          if (!a.owns(request.serviceWorker() ? undefined : request.frame().page())) {
            await go();
            return;
          }
          const [headers, raw, url] = [await request.allHeaders(), request.postDataBuffer(), rule.url ?? request.url()];
          const carried = [request.url(), raw?.toString() ?? "", ...Object.values(headers)].some((v) => a.carries(v));
          if (carried || urlProblem(request.url(), url)) {
            if (await go()) count(carried ? WHY.carried : WHY.site);
            return;
          }
          for (const [name, value] of Object.entries(rule.headers ?? {}))
            if (value === null) delete headers[name.toLowerCase()];
            else headers[name.toLowerCase()] = value;
          const text = raw && textOf(raw);
          const edits = typeof rule.body === "object" && text?.length ? rule.body : [];
          const postData = edits.some((e) => text!.includes(e.find))
            ? edits.reduce((t, e) => t.split(e.find).join(e.with), text!)
            : typeof rule.body === "string"
              ? rule.body
              : undefined;
          // A request the pace stops is not counted: it did not go.
          if (await go({ url, headers, ...(postData !== undefined ? { postData } : {}) })) {
            if (Array.isArray(rule.body) && postData === undefined) count(WHY.body);
            count("rewritten");
          }
        } catch {
          // A rule before this one may have left the URL it sent the request to for this one to
          // charge: it pays now, unchanged, or the request does not go (a charge that fails too).
          if (await go(undefined, true).catch(() => false)) count(WHY.failed);
        }
      };
      const what = [
        rule.url && `url -> ${rule.url}`,
        rule.headers && `headers ${Object.keys(rule.headers).join(", ")}`,
      ];
      handler.line = () => {
        const counts = [...n].map(([why, k]) => `${k} ${why}`).join(", ");
        return `${pattern}: ${[...what, rule.body !== undefined && "body"].filter(Boolean).join(", ")}; ${counts}`;
      };
      rewriting.add(handler);
      await a.context.route(pattern, handler);
      // The pace reads which route runs after a rule from Playwright's own list: refused when it cannot.
      if (!routesOf(a.context)?.some((r) => r.handler === handler)) {
        await a.context.unroute(pattern, handler);
        const text =
          "### Error\nThe browser's route list does not read as this version expects, so the pace could not follow a rule. Nothing was added.";
        return { content: [{ type: "text", text }], isError: true };
      }
      const old = a.rules.get(pattern);
      if (old) await a.context.unroute(pattern, old);
      a.rules.set(pattern, handler);
      await a.added();
      return { content: [{ type: "text", text: `### Result\nRewriting requests that match ${pattern}.` }] };
    },
  };
}
