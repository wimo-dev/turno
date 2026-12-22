import { getHeapStatistics } from "node:v8";
import type { BrowserContext, Frame, Page, Request, Response } from "patchright-core";
import { sameSiteFrame } from "./health.js";
import { credentialName } from "./network-redact.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

// `browser_capture`: the session's own requests, from context events (no route). Raw in memory only,
// formatted at each read for the network rules and the redactor; stop, session end and close drop it.
export const CAPTURE_TOOL = "browser_capture";
const KEPT = 2000;
const SHOWN = 200;
const TYPES = new Set(["fetch", "xhr", "document"]); // static resources left out, as upstream does
// Text bodies only, up to 2 MB read, 256 KB shown, 32 MB kept per session and 128 MB across captures.
const MB = 1024 * 1024;
const CUT = MB / 4;
const PAST = MB / 16;
export const SESSION_BYTES = 32 * MB;
export const SERVER_BYTES = 128 * MB;
// V8's young generation, inside heap_size_limit: 3 semi-spaces, 48, 192 and 96 MB by default on Node 22, 24
// and 26 (V8 does not report it), so the largest, or three times a semi-space the server is started with. V8 reads
// NODE_OPTIONS, then the command line, and the last setting wins, in either spelling.
export const youngBytes = (execArgv: readonly string[], nodeOptions = "") => {
  const set = [...`${nodeOptions} ${execArgv.join(" ")}`.matchAll(/--?max[-_]semi[-_]space[-_]size=\+?(\d+)/g)];
  return Math.max(192, 3 * Number(set.at(-1)?.[1] ?? 0)) * MB;
};
const YOUNG = youngBytes(process.execArgv, process.env.NODE_OPTIONS);
const TEXT = /^text\/|json|xml|x-www-form-urlencoded|javascript/i;
const ENDS = /[\s"'&;,<>{}[\]()]/;

/**
 * A frame's site: its URL's, or for a `srcdoc` or `about:blank` frame, which has no host, its document's origin as
 * the frame reports it (whoever made or navigated it decides it). An opaque or unreadable one counts as no site.
 */
const siteOf = (frame: Frame): string | Promise<string> =>
  /^about:(blank|srcdoc)([?#]|$)/.test(frame.url())
    ? frame.evaluate(() => self.origin, undefined, { isolatedContext: true }).then(String, () => "null")
    : frame.url();

// A sign-in's request body is withheld whole: one a tab sends once the vault guard held it (browser_login
// filled it, or a vault value was typed in it) until the tab closes, or one naming a credential field
// in a form, JSON or multipart body.
const FIELD = /(?:^|&)([^=&\s]{1,100})=|"((?:[^"\\\n]|\\.){1,100})"\s*:|\bname="([^"]{1,100})"/g;
const namesCredential = (body: string) =>
  [...body.matchAll(FIELD)].some((m) => credentialName(m[1] ?? m[2] ?? m[3] ?? ""));

type Body = string | { text: string; size: number };
type Entry = { method: string; url: string; type: string; end?: string; req?: Body; res?: Body; held?: number };
type Sent = { request: Request; page: Page; sub: boolean; data: Buffer | null };

export class SessionCapture {
  private readonly entries: Entry[] = [];
  private readonly byRequest = new WeakMap<Request, Entry>();
  private dropped = 0;
  private otherSites = 0;
  private lowMemory = 0;
  /** Requests of a frame without a host, until its origin is read. */
  private readonly reading = new Map<Entry, Promise<unknown>>();
  /** What this capture's bodies hold, in bytes. */
  held = 0;
  stopped = false;
  private readonly onRequest = (request: Request) => this.add(request);
  private readonly onResponse = (response: Response) => this.end(response.request(), `[${response.status()}]`);
  private readonly onFailed = (request: Request) => this.end(request, `failed: ${request.failure()?.errorText}`);
  private readonly onFinished = (request: Request) => void this.response(request);
  private readonly onClose = () => this.stop();

  constructor(
    readonly context: BrowserContext,
    private readonly owns: (page: Page) => boolean,
    private readonly allFrames: boolean,
    private readonly bodies = false,
    /** What the server's captures hold of bodies, this one's included. */
    private readonly server = () => 0,
    private readonly heap: () => { used_heap_size: number; heap_size_limit: number } = getHeapStatistics,
    private readonly signIn?: (page: Page) => boolean,
  ) {
    context.on("request", this.onRequest).on("response", this.onResponse);
    context.on("requestfailed", this.onFailed).on("requestfinished", this.onFinished).on("close", this.onClose);
  }

  private end(request: Request, end: string): void {
    Object.assign(this.byRequest.get(request) ?? {}, { end });
  }

  private add(request: Request): void {
    let frame: ReturnType<Request["frame"]>;
    try {
      frame = request.frame();
    } catch {
      return; // a service worker's request: no tab sent it
    }
    const page = frame.page();
    if (!this.owns(page) || !TYPES.has(request.resourceType())) return;
    const entry: Entry = { method: request.method(), url: request.url(), type: request.resourceType() };
    this.byRequest.set(request, entry);
    const sub = frame !== page.mainFrame();
    const sent: Sent = { request, page, sub, data: this.bodies ? request.postDataBuffer() : null };
    const site = sub ? siteOf(frame) : "";
    // A frame without a host is recorded once its origin is read, so its requests can come after later ones.
    const admit = (origin: string) => this.admit(entry, sent, origin);
    if (typeof site === "string") admit(site);
    else
      this.reading.set(
        entry,
        site.then((origin) => this.reading.delete(entry) && admit(origin)),
      );
  }

  private admit(entry: Entry, { request, page, sub, data }: Sent, site: string): void {
    // A frame of another site (a sign-in provider's, an ad) is not the page's, unless frames is "all".
    const at = () => (request.isNavigationRequest() ? request.url() : site);
    if (!this.allFrames && sub && !sameSiteFrame(at(), page.url())) {
      this.otherSites++;
      return;
    }
    if (data) void this.request(entry, request, sub ? site : undefined, page.url(), data, !!this.signIn?.(page));
    if (this.entries.push(entry) > KEPT) {
      this.held -= this.entries.shift()?.held ?? 0;
      this.dropped++;
    }
  }

  /**
   * What a frame of another site sends, or what goes to one, is never kept, whatever frames says. The sender is
   * the request's `Origin` (a form a frame posts into the top page or into a child lands there), read with the
   * request's full headers, and a frame's own document.
   */
  private async request(
    entry: Entry,
    request: Request,
    frameUrl: string | undefined,
    top: string,
    data: Buffer,
    signIn: boolean,
  ) {
    entry.req = "(not read yet)";
    const headers = await request.allHeaders().catch(() => undefined);
    if (this.stopped || !this.entries.includes(entry)) return;
    const foreign = (url: string) => !sameSiteFrame(url, top);
    if (!headers) entry.req = "[not kept: its headers could not be read]";
    else if (
      (headers.origin !== undefined && foreign(headers.origin)) ||
      (frameUrl !== undefined && (foreign(frameUrl) || foreign(request.url())))
    )
      entry.req = "[withheld: a frame of another site]";
    else if (signIn || namesCredential(data.subarray(0, 2 * MB).toString())) entry.req = "[withheld: sign-in]";
    else entry.req = this.unread(headers["content-type"], data.length) ?? this.keep(entry, data);
  }

  private async response(request: Request): Promise<void> {
    const entry = this.byRequest.get(request);
    if (entry) await this.reading.get(entry);
    const live = entry && this.bodies && this.entries.includes(entry);
    const response = live ? await request.response().catch(() => null) : null;
    if (!entry || !response) return;
    const headers = response.headers();
    const unread = this.unread(headers["content-type"], Number(headers["content-length"]));
    const body = unread ? null : await response.body().catch(() => null);
    if (this.stopped || !this.entries.includes(entry)) return;
    entry.res = unread ?? (body ? this.keep(entry, body) : "[not read: the browser no longer holds it]");
  }

  /** Why a body is not read, known before reading it. */
  private unread(type = "", size: number): string | undefined {
    if (!TEXT.test(type)) return `[not kept: ${type || "no type"}${size >= 0 ? `, ${size} bytes` : ""}]`;
    if (size > 2 * MB) return `[not read: ${size} bytes, over 2 MB]`;
    if (this.server() >= SERVER_BYTES) return "[not read: the server's capture memory is full]";
    // Bodies live in the server's heap: past 75 % of its old generation, reads stop before anything else.
    const { used_heap_size, heap_size_limit } = this.heap();
    if (used_heap_size <= (heap_size_limit - YOUNG) * 0.75) return undefined;
    this.lowMemory++;
    return "[not read: the server is low on memory]";
  }

  private keep(entry: Entry, body: Buffer): Body {
    let text = body.subarray(0, CUT + PAST).toString();
    let end = text.length;
    if (body.length > CUT + PAST) while (end > 0 && !ENDS.test(text[end - 1]!)) end--;
    text = text.slice(0, end);
    entry.held = (entry.held ?? 0) + Buffer.byteLength(text);
    this.held += Buffer.byteLength(text);
    // Past the session's share the oldest bodies go; their requests stay listed.
    for (const e of this.entries) {
      if (this.held <= SESSION_BYTES) break;
      if (!e.held || e === entry) continue; // the body being kept is the newest, whatever its entry's age
      this.held -= e.held;
      e.held = 0;
      e.req &&= "[body dropped]";
      e.res &&= "[body dropped]";
    }
    return body.length > CUT ? { text, size: body.length } : text;
  }

  list(): string[] {
    const first = this.dropped + Math.max(0, this.entries.length - SHOWN) + 1;
    const lines = this.entries
      .slice(-SHOWN)
      .map((e, i) => `${first + i}. [${e.method}] ${e.url} => ${e.end ?? "no answer yet"} (${e.type})`);
    return lines.length ? lines : ["No request recorded yet."];
  }

  /** A request's bodies, masked before cutting each preview. */
  get(index: number, redact = (text: string) => text): string[] {
    const e = this.entries[index - 1 - this.dropped];
    if (!e) throw new Error(`browser_capture: no request ${index} in the capture; list shows the numbers`);
    if (!this.bodies) return ["This capture keeps no bodies: start it with bodies true."];
    const shown = (body: Body) => {
      if (typeof body === "string") return redact(body);
      const bytes = Buffer.from(redact(body.text));
      // Masking can shrink the text: leave out the last 64 KB, where a value may be cut (a longer one shows its start).
      const limit = body.size > CUT + PAST ? Math.max(0, bytes.length - PAST) : CUT;
      const preview = new TextDecoder().decode(bytes.subarray(0, Math.min(CUT, limit)), { stream: true });
      return `${preview}\n[truncated at 256 KB of ${body.size} bytes]`;
    };
    const res = e.res === undefined ? (e.end ? "(not read yet)" : "(no answer yet)") : shown(e.res);
    const req = e.req === undefined ? "(none)" : shown(e.req);
    return [`${index}. [${e.method}] ${e.url}`, "### Request body", req, "### Response body", res];
  }

  counts(): string {
    const left = this.otherSites
      ? `, ${this.otherSites} from other sites' frames left out (frames "all" keeps them)`
      : "";
    const low = this.lowMemory ? `, ${this.lowMemory} bodies not read: the server was low on memory` : "";
    return `${this.entries.length} kept${this.dropped ? `, ${this.dropped} oldest dropped (${KEPT} at most)` : ""}${left}${low}`;
  }

  clear(): void {
    this.entries.length = this.dropped = this.otherSites = this.held = this.lowMemory = 0;
    this.reading.clear(); // a request still being read belongs to what is cleared
  }

  /** Stops listening and drops every entry at once. */
  stop(): void {
    this.stopped = true;
    this.clear();
    this.context.off("request", this.onRequest).off("response", this.onResponse);
    this.context.off("requestfailed", this.onFailed).off("requestfinished", this.onFinished).off("close", this.onClose);
  }
}

/** What the host gives `browser_capture`: the server's captures by session, or why it is off. */
export interface CaptureAccess {
  captures: Map<string, SessionCapture>;
  key: string;
  context: BrowserContext;
  owns: (page: Page) => boolean;
  /** Reads the session cookies and storage, so a value of theirs in a body is masked. */
  refresh: () => Promise<unknown>;
  /** The network rules and the redactor, as they stand now. */
  redact: (text: string) => string;
  /** Writes `text` to the workspace file `filename` (`checkFile`), redacted as now; says where. */
  save: (filename: string, text: string) => Promise<string>;
  /** Whether the vault guard ever held the tab: a sign-in's body is never kept. */
  signIn: (page: Page) => boolean;
  refused?: string;
}

export function endCapture(captures: Map<string, SessionCapture>, key: string): void {
  captures.get(key)?.stop();
  captures.delete(key);
}

export function captureTool(): TurnoTool {
  let built: ToolSchema | undefined;
  return {
    get schema() {
      const z = upstream().utils.z;
      built ??= {
        name: CAPTURE_TOOL,
        title: "Record the session's requests",
        description:
          "A read-only record of the fetch, XHR and document requests of this session's own tabs, kept across navigations, back and new tabs. action start begins (replacing a running one); list shows them, credentials masked; get shows one's bodies; clear empties it; stop ends it and drops what it kept. Frames of other sites than the top page's are left out unless start has frames \"all\". Bodies are kept only when start has bodies true: text ones, 256 KB each.",
        inputSchema: z.object({
          action: z.enum(["start", "stop", "list", "clear", "get"]),
          frames: z.enum(["top", "all"]).optional().describe('For start: "top" (the default) or "all"'),
          bodies: z.boolean().optional().describe("For start: keep request and response bodies"),
          index: z.number().optional().describe("For get: the request's number in list"),
          filename: z.string().optional().describe("For get: a file to save the bodies to, masked, instead"),
        }),
        type: "readOnly",
      };
      return built;
    },
    async handle(ctx, params) {
      const access = ctx.capture;
      if (!access || access.refused) throw new Error(access?.refused ?? "browser_capture needs the session's browser");
      const { captures, key, context } = access;
      const running = captures.get(key);
      const live = running?.stopped === false ? running : undefined;
      if (!live || params.action === "start" || params.action === "stop") endCapture(captures, key);
      const server = () => [...captures.values()].reduce((n, c) => n + c.held, 0);
      if (params.action === "start")
        captures.set(
          key,
          new SessionCapture(
            context,
            access.owns,
            params.frames === "all",
            !!params.bodies,
            server,
            undefined,
            access.signIn,
          ),
        );
      if (params.action === "clear") live?.clear();
      if (params.action === "get" && live) await access.refresh();
      let lines =
        params.action === "start"
          ? ["Recording this session's requests; list shows them, stop ends it and drops them."]
          : !live
            ? ["No capture is running: start one with action start."]
            : params.action === "stop"
              ? ["Stopped; what the capture kept is dropped."]
              : params.action === "clear"
                ? ["Cleared; the capture goes on."]
                : params.action === "get"
                  ? live.get(Number(params.index), access.redact)
                  : live.list();
      if (params.action === "get" && live && typeof params.filename === "string") {
        const file = await access.save(params.filename, lines.join("\n"));
        lines = [`Saved to ${file}, masked as of now. Nothing deletes the file.`];
      }
      const counts =
        live && (params.action === "list" || params.action === "clear") ? ["### Capture", live.counts()] : [];
      return { content: [{ type: "text", text: ["### Result", ...lines, ...counts].join("\n") }] };
    },
  };
}
