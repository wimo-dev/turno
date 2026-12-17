import type { BrowserContext, Route } from "patchright-core";
import { siteKey } from "./health.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

export const REWRITE_TOOL = "browser_route_rewrite";
export type RewriteHandler = (route: Route) => Promise<void>;

/** From the host: why no rule (engine, attach mode), the session's rules, the route guards, then the pace first again. */
export interface RewriteAccess {
  refused?: string;
  context: BrowserContext;
  rules: Map<string, RewriteHandler>;
  admit(pattern: string): Promise<string | undefined>;
  added(): Promise<void>;
}

/** Why the request at `from` goes on unchanged instead of to `to`: not an address, another site, or https dropped. */
function urlProblem(from: string, to: string): string | undefined {
  const [a, b] = [URL.parse(from), URL.parse(to)];
  if (!a || !b) return "not an address";
  if (siteKey(a.hostname) !== siteKey(b.hostname)) return "another site";
  return a.protocol === "https:" && b.protocol !== "https:" ? "https dropped" : undefined;
}

/** Why `url` is refused before the rule is added: not an http(s) address, a user or password in it (Chrome would keep sending them), or, for a pattern with a fixed origin, another site. */
function ruleProblem(pattern: string, url: string): string | undefined {
  const to = URL.parse(url);
  if (!to || !/^https?:$/.test(to.protocol)) return "request.url must be an http(s) address";
  if (to.username || to.password) return "request.url takes no user name or password";
  const origin = /^https?:\/\/[^/*?]+/i.exec(pattern)?.[0];
  const cross = origin ? urlProblem(origin, url) : undefined;
  return cross ? `request.url is refused: ${cross} (from ${origin})` : undefined;
}

function rewriteSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: REWRITE_TOOL,
    title: "Rewrite matching requests",
    description:
      "Send the requests a URL pattern matches to another URL, inside the browser: same site only, never from https to http. browser_unroute removes a rule.",
    inputSchema: z.object({
      pattern: z.string().min(1, "pattern is empty").describe('URL pattern, as browser_route takes it ("**/api/**")'),
      request: z.object({ url: z.string().describe("The address to send it to instead, on the same site") }),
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
      const [a, pattern, { url }] = [context.rewrite, String(params.pattern), params.request as { url: string }];
      const problem =
        !a || a.refused ? (a?.refused ?? "no browser") : (ruleProblem(pattern, url) ?? (await a.admit(pattern)));
      const said = /Nothing was added\./.test(String(problem)) ? problem : `${problem}. Nothing was added.`;
      if (problem || !a) return { content: [{ type: "text", text: `### Error\n${said}` }], isError: true };
      const rule: RewriteHandler = (route) => route.fallback(urlProblem(route.request().url(), url) ? {} : { url });
      const old = a.rules.get(pattern);
      if (old) await a.context.unroute(pattern, old);
      a.rules.set(pattern, rule);
      await a.context.route(pattern, rule);
      await a.added();
      return { content: [{ type: "text", text: `### Result\nRewriting requests that match ${pattern}.` }] };
    },
  };
}
