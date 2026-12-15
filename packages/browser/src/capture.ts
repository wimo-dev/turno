import type { BrowserContext, Page, Request, Response } from "patchright-core";
import { sameSiteFrame } from "./health.js";
import type { TurnoTool } from "./tools.js";
import { type ToolSchema, upstream } from "./upstream.js";

// `browser_capture`: the session's own requests, from context events (no route). Raw in memory only,
// formatted at each read for the network rules and the redactor; stop, session end and close drop it.
export const CAPTURE_TOOL = "browser_capture";
const KEPT = 2000;
const SHOWN = 200;
const TYPES = new Set(["fetch", "xhr", "document"]); // static resources left out, as upstream does

type Entry = { method: string; url: string; type: string; end?: string };

export class SessionCapture {
  private readonly entries: Entry[] = [];
  private readonly byRequest = new WeakMap<Request, Entry>();
  private dropped = 0;
  private otherSites = 0;
  stopped = false;
  private readonly onRequest = (request: Request) => this.add(request);
  private readonly onResponse = (response: Response) => this.end(response.request(), `[${response.status()}]`);
  private readonly onFailed = (request: Request) => this.end(request, `failed: ${request.failure()?.errorText}`);
  private readonly onClose = () => this.stop();

  constructor(
    readonly context: BrowserContext,
    private readonly owns: (page: Page) => boolean,
    private readonly allFrames: boolean,
  ) {
    context.on("request", this.onRequest).on("response", this.onResponse);
    context.on("requestfailed", this.onFailed).on("close", this.onClose);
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
    // A frame of another site (a sign-in provider's, an ad) is not the page's, unless frames is "all".
    const at = () => (request.isNavigationRequest() ? request.url() : frame.url());
    if (!this.allFrames && frame !== page.mainFrame() && !sameSiteFrame(at(), page.url())) {
      this.otherSites++;
      return;
    }
    const entry: Entry = { method: request.method(), url: request.url(), type: request.resourceType() };
    this.byRequest.set(request, entry);
    if (this.entries.push(entry) > KEPT) this.dropped += this.entries.splice(0, 1).length;
  }

  list(): string[] {
    const first = this.dropped + Math.max(0, this.entries.length - SHOWN) + 1;
    const lines = this.entries
      .slice(-SHOWN)
      .map((e, i) => `${first + i}. [${e.method}] ${e.url} => ${e.end ?? "no answer yet"} (${e.type})`);
    return lines.length ? lines : ["No request recorded yet."];
  }

  counts(): string {
    const left = this.otherSites
      ? `, ${this.otherSites} from other sites' frames left out (frames "all" keeps them)`
      : "";
    return `${this.entries.length} kept${this.dropped ? `, ${this.dropped} oldest dropped (${KEPT} at most)` : ""}${left}`;
  }

  clear(): void {
    this.entries.length = this.dropped = this.otherSites = 0;
  }

  /** Stops listening and drops every entry at once. */
  stop(): void {
    this.stopped = true;
    this.clear();
    this.context.off("request", this.onRequest).off("response", this.onResponse);
    this.context.off("requestfailed", this.onFailed).off("close", this.onClose);
  }
}

/** What the host gives `browser_capture`: the server's captures by session, or why it is off. */
export interface CaptureAccess {
  captures: Map<string, SessionCapture>;
  key: string;
  context: BrowserContext;
  owns: (page: Page) => boolean;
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
          "A read-only record of the fetch, XHR and document requests of this session's own tabs, kept across navigations, back and new tabs. action start begins (replacing a running one); list shows them, credentials masked; clear empties it; stop ends it and drops what it kept. Frames of other sites than the top page's are left out unless start has frames \"all\".",
        inputSchema: z.object({
          action: z.enum(["start", "stop", "list", "clear"]),
          frames: z.enum(["top", "all"]).optional().describe('For start: "top" (the default) or "all"'),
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
      if (params.action === "start")
        captures.set(key, new SessionCapture(context, access.owns, params.frames === "all"));
      if (params.action === "clear") live?.clear();
      const lines =
        params.action === "start"
          ? ["Recording this session's requests; list shows them, stop ends it and drops them."]
          : !live
            ? ["No capture is running: start one with action start."]
            : params.action === "stop"
              ? ["Stopped; what the capture kept is dropped."]
              : params.action === "clear"
                ? ["Cleared; the capture goes on."]
                : live.list();
      const counts =
        live && (params.action === "list" || params.action === "clear") ? ["### Capture", live.counts()] : [];
      return { content: [{ type: "text", text: ["### Result", ...lines, ...counts].join("\n") }] };
    },
  };
}
