import type { BrowserContext, Page, Request, Response } from "patchright-core";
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
  stopped = false;
  private readonly onRequest = (request: Request) => this.add(request);
  private readonly onResponse = (response: Response) => this.end(response.request(), `[${response.status()}]`);
  private readonly onFailed = (request: Request) => this.end(request, `failed: ${request.failure()?.errorText}`);
  private readonly onClose = () => this.stop();

  constructor(
    readonly context: BrowserContext,
    private readonly owns: (page: Page) => boolean,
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
    // Only the top frame for now: a frame of another site (a sign-in provider's) is not the page's.
    const page = frame.page();
    if (!this.owns(page) || frame !== page.mainFrame() || !TYPES.has(request.resourceType())) return;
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

  /** Stops listening and drops every entry at once. */
  stop(): void {
    this.stopped = true;
    this.entries.length = 0;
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
      built ??= {
        name: CAPTURE_TOOL,
        title: "Record the session's requests",
        description:
          "A read-only record of the fetch, XHR and document requests of this session's own tabs, kept across navigations, back and new tabs. action start begins (replacing a running one); list shows them, credentials masked; stop ends it and drops what it kept.",
        inputSchema: upstream().utils.z.object({ action: upstream().utils.z.enum(["start", "stop", "list"]) }),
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
      if (!live || params.action !== "list") endCapture(captures, key);
      if (params.action === "start") captures.set(key, new SessionCapture(context, access.owns));
      const lines =
        params.action === "start"
          ? ["Recording this session's requests; list shows them, stop ends it and drops them."]
          : !live
            ? ["No capture is running: start one with action start."]
            : params.action === "stop"
              ? ["Stopped; what the capture kept is dropped."]
              : live.list();
      return { content: [{ type: "text", text: ["### Result", ...lines].join("\n") }] };
    },
  };
}
