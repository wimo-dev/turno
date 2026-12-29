import { classifyPage } from "./challenge.js";
import { readExits } from "./exits.js";
import { readIdentitySettings } from "./settings.js";
import { readLaunchRecord } from "./shapes.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

/**
 * `browser_probe`: load one page and report what a site answers to this identity's shape and exit,
 * without any credential. It is the measurement a bench starts with: the status, the WAF headers
 * (server, CDN, incident or ray id), and whether the page is a form, a captcha or a block, read by
 * turno's own challenge detector.
 *
 * It runs in the session's own browser context, the one a benchmark has launched through an exit,
 * because a persistent context has no `browser()` to open a fresh one from. It types nothing and
 * signs in nowhere; the URL goes through the identity's policy like a navigation, and a redirect
 * to another origin is stopped if the policy does not allow that host. A page it opened itself is
 * closed after the read, and the tab the session was on is left as it was.
 */

/** Headers that name the network or the WAF, never a cookie or a private value. */
const WAF_HEADERS = [
  "server",
  "x-cdn",
  "via",
  "cf-ray",
  "cf-mitigated",
  "x-iinfo",
  "x-akamai-transformed",
  "x-akamai-request-id",
  "x-sucuri-id",
  "retry-after",
  "x-ratelimit-remaining",
];

/** How long a probe waits for the page's first answer. */
const DEFAULT_TIMEOUT_MS = 30_000;

function probeSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_probe",
    title: "Probe a page without a credential",
    description: [
      "Load one page in the session's browser and report what the site answers to this identity's shape and exit, typing nothing: the HTTP status, the WAF headers (server, CDN, ray or incident id), and a verdict, form, captcha, block, unavailable or unknown, read from the page.",
      "Use it to find out whether a site refuses the network or the browser before anyone signs in; browser_shape says which shape and exit the launch used.",
      "The URL goes through the identity's policy like a navigation, and a redirect to another origin the policy does not allow is stopped.",
    ].join(" "),
    inputSchema: z.object({
      url: z.string().describe("The page to load"),
      timeoutMs: z
        .number()
        .min(1_000, "timeoutMs is at least 1000")
        .max(120_000, "timeoutMs is at most 120000")
        .optional()
        .describe("Longest wait for the page's first answer, in milliseconds (default 30000)"),
    }),
    // It navigates a page, as browser_navigate does: an action, not a read of the current page.
    type: "action",
  };
}

/**
 * The verdict: turno's own challenge detector (the same one a failed sync is named by), then two
 * signs a block leaves that it does not name, a WAF error code in the text and a page with no
 * field to type in.
 */
function verdictOf(challenge: { kind: string } | undefined, text: string, hasField: boolean): string {
  if (challenge) return challenge.kind;
  if (/\bError 1[56]\b|Access denied|The requested URL was rejected|Reference #\d+\./i.test(text)) return "block";
  return hasField ? "form" : "unknown";
}

export function probeTool(): TurnoTool {
  let built: ToolSchema | undefined;
  return {
    get schema() {
      built ??= probeSchema();
      return built;
    },
    async handle(ctx, params) {
      const url = typeof params.url === "string" ? params.url.trim() : "";
      if (!/^https?:\/\//i.test(url)) return fail("browser_probe needs an http or https url");
      const timeout = typeof params.timeoutMs === "number" ? params.timeoutMs : DEFAULT_TIMEOUT_MS;
      const context = ctx.browserContext;
      if (!context) return fail("browser_probe needs the browser: the host opens it for this tool");
      const origin = new URL(url).origin;
      // The policy already refused a host it does not allow (`policy.ts`); a redirect leaves only
      // within that host, so the probe never ends on an origin the call did not ask for.
      const sameOriginRule = (
        route: {
          request(): { isNavigationRequest(): boolean; url(): string };
          abort(): Promise<void>;
          continue(): Promise<void>;
        },
        limit: string,
      ) => {
        if (!route.request().isNavigationRequest()) return route.continue();
        const to = new URL(route.request().url());
        if (to.origin === limit) return route.continue();
        return route.abort();
      };
      const page = await context.newPage();
      try {
        await page.route("**/*", (route) => sameOriginRule(route, origin));
        const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
        const status = response?.status() ?? null;
        const headers = response?.headers() ?? {};
        const facts = await page.evaluate(() => ({
          // biome-ignore lint/performance/useDomNodeTextContent: the visible text is what a WAF page says
          text: (document.body?.innerText ?? "").replace(/\s+/g, " ").slice(0, 400),
          hasField: Boolean(
            document.querySelector(
              "input[type=password], input[type=email], input[name*=usuario i], input[name*=user i]",
            ),
          ),
        }));
        const waf = Object.fromEntries(WAF_HEADERS.filter((h) => headers[h]).map((h) => [h, headers[h]]));
        const verdict = verdictOf(await classifyPage(page), facts.text, facts.hasField);
        const output = {
          url,
          finalUrl: page.url(),
          redirectedOffOrigin: new URL(page.url()).origin !== origin,
          status,
          verdict,
          headers: waf,
          bodyHead: facts.text,
        };
        return { content: [{ type: "text", text: `### Result\n${JSON.stringify(output)}` }] };
      } catch (error) {
        return fail(`browser_probe could not load ${url}: ${(error as Error).message.split("\n")[0]}`);
      } finally {
        // The probe opened its own page: it closes it, and the session's tab stays as it was.
        await page.close().catch(() => {});
      }
    },
  };
}

function shapeSchema(): ToolSchema {
  const z = upstream().utils.z;
  return {
    name: "browser_shape",
    title: "The browser shape and exit this session uses",
    description:
      "Report how a site sees this launch and where its traffic leaves: the engine, the shape profile and the user agent and window the last launch used, and the egress rotation with the exit it chose. Read from what the launch recorded, never a credential or a secret.",
    inputSchema: z.object({}),
    type: "readOnly",
  };
}

export function shapeTool(): TurnoTool {
  let built: ToolSchema | undefined;
  return {
    get schema() {
      built ??= shapeSchema();
      return built;
    },
    browser: false,
    async handle(ctx) {
      const vault = ctx.vault;
      if (!vault) return fail("browser_shape needs a browser identity: this server runs without --identity");
      const { id, env } = vault.identity;
      // What the last launch recorded, never a fresh read of files a person may have edited since.
      const recorded = readLaunchRecord(id, env);
      const settings = readIdentitySettings(id, env);
      let egress: Record<string, unknown> | undefined;
      if (settings?.egress) {
        const catalog = readExits(env);
        egress = {
          rotation: settings.egress.rotation,
          rows: settings.egress.rows.map((row) => ({
            name: row,
            declared: row in catalog.exits,
            kind: catalog.exits[row]?.kind,
            enabled: catalog.exits[row]?.enabled !== false,
          })),
          used: recorded?.exit ?? null,
        };
      }
      const output = {
        engine: ctx.engine ?? recorded?.engine ?? "chrome",
        profile: settings?.shape?.profile,
        launch: recorded
          ? { at: recorded.at, userAgent: recorded.shape?.userAgent, window: recorded.shape?.window }
          : null,
        egress,
      };
      return { content: [{ type: "text", text: `### Result\n${JSON.stringify(output)}` }] };
    },
  };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: `### Error\n${message}` }], isError: true };
}
