import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { replaceFileSync } from "turno-core/paths";
import { siteKey } from "./health.js";
import { identityStateDir } from "./ids.js";
import { BLOCK_VENDORS } from "./challenge-markers.js";
import type { ApiBlockEvent, PageChallenge } from "./reputation.js";

/** After a site refused the browser with high confidence, requests to it get SITE_COOLDOWN for a while. */
export const COOLDOWN_MS = 15 * 60_000;
/** Attach mode drives the person's own Chrome, accounts and address, and keeps it in memory only. */
export const ATTACH_COOLDOWN_MS = 60 * 60_000;

/** What refused the browser (`403 from cloudflare's block on host/path`), and from when to when. */
type Cooldown = { since: string; until: string; by: string };

const tools = (names: string) => new Set(names.match(/\S+/g)?.map((n) => `browser_${n}`));
/**
 * The tools that still run on a tab of a cooling site: they read it, leave it, or act on the browser rather than the
 * page. Any other tool, one added later too, is refused there (`test/cooldown.test.ts` sorts every tool).
 */
export const COOLDOWN_READ_TOOLS: ReadonlySet<string> = tools(`
  snapshot read find extract observe take_screenshot wait_for request_human tabs close navigate console_messages
  console_clear network_requests network_request network_clear storage_state
  cookie_get cookie_list localstorage_get localstorage_list sessionstorage_get sessionstorage_list generate_locator
  verify_element_visible verify_list_visible verify_text_visible verify_value get_config pdf_save annotate
  highlight hide_highlight route route_list unroute webmcp_list
  start_recording stop_recording start_tracing stop_tracing start_video stop_video video_chapter video_show_actions
  video_hide_actions flows record batch replay`);

/** The vendor of a block page (`BLOCK_VENDORS`), the page-load twin of a high api-block; never a captcha's. */
export function pageBlockVendor(e: PageChallenge): string | undefined {
  if (e.kind !== "block") return undefined;
  return e.markers.find((m) => BLOCK_VENDORS.some((v) => v.marker === m))?.split(":")[0];
}

export function cooldownPath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(identityStateDir(id, env), "cooldown.json");
}

export class CooldownTable {
  private readonly sites: Map<string, Cooldown>;
  /** `cooldown-clears.json`, written by `reputation --clear-cooldown` only: a clear names the `since` it ends. */
  private readonly clears: string | undefined;
  /** Called when a cool-down starts, or a check finds one cleared or back (a clears file removed): `lastEnd` moved. */
  onChange?: () => void;
  /** The sites whose cool-down a clear ended, as last checked. */
  private readonly ended = new Set<string>();
  /** That the file could not be written, said once in a refusal (then ""); the cool-down holds in memory. */
  private unsaved: string | undefined;

  /** `file` keeps it for an identity's own profile; undefined keeps it in memory only. */
  constructor(
    private readonly file: string | undefined,
    readonly durationMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.clears = file && join(dirname(file), "cooldown-clears.json");
    this.sites = new Map(Object.entries(file ? read<Cooldown>(file, "sites", cooldown) : {}));
  }

  /** A high-confidence refusal extends its site's cool-down to the full duration from now; a `possible` one never. */
  note({ confidence, site, host, path, status, vendor }: Omit<ApiBlockEvent, "ts">): void {
    if (confidence === "high" && vendor) this.start(site, `${status} from ${vendor}'s block on ${host}${path}`);
  }

  /** A vendor's block page on its own site (`pageBlockVendor`) extends it too. */
  notePage(e: PageChallenge): void {
    const vendor = pageBlockVendor(e);
    if (vendor) this.start(e.site, `${vendor}'s block page`);
  }

  private start(site: string, by: string): void {
    const t = this.now();
    const prev = this.sites.get(siteKey(site));
    const until = new Date(Math.max(t + this.durationMs, prev ? Date.parse(prev.until) : 0)).toISOString();
    this.sites.set(siteKey(site), { since: new Date(t).toISOString(), until, by });
    this.save();
    this.onChange?.();
  }

  /** Ends `site`'s cool-down, for a server already running too; false when it was not cooling down. */
  clear(site: string): boolean {
    const c = this.active(siteKey(site));
    if (!c || !this.clears) return false;
    write(this.clears, { clears: { ...read<string>(this.clears, "clears", at), [siteKey(site)]: c.since } });
    return true;
  }

  /** When `site`'s cool-down ends, at most the full duration from now; undefined when it is not cooling down. */
  until(site: string): string | undefined {
    const c = this.active(siteKey(site));
    const cap = this.now() + this.durationMs; // as `refusal` sets a far end back, without writing the file here
    return c && Date.parse(c.until) > cap ? new Date(cap).toISOString() : c?.until;
  }

  /** `key`'s cool-down while it lasts and no clear names its start. */
  private active(key: string): Cooldown | undefined {
    const c = this.sites.get(key);
    if (!c || Date.parse(c.until) <= this.now()) return undefined;
    const ended = !!this.clears && read<string>(this.clears, "clears", at)[key] === c.since;
    if (ended !== this.ended.has(key)) {
      if (ended) this.ended.add(key);
      else this.ended.delete(key);
      this.onChange?.();
    }
    return ended ? undefined : c;
  }

  /** When the last cool-down `refusal` applies ends (epoch ms; `gate.cooling`): clears read, far ends capped. */
  lastEnd(): number | undefined {
    const last = Math.max(
      ...[...this.sites.keys()].map((key) => Date.parse(this.until(key) ?? "")).filter((t) => t > 0),
    );
    return last > 0 ? last : undefined;
  }

  /** The SITE_COOLDOWN message for a request to `url`, or undefined when its site is not cooling down. */
  refusal(url: string): string | undefined {
    const u = URL.canParse(url) ? new URL(url) : undefined;
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return undefined;
    const key = siteKey(u.hostname);
    const c = this.active(key);
    if (!c) return undefined;
    const t = this.now();
    let note = "";
    // No end lies further than the full duration from now but a clock that moved or a hand edit: set back, said once.
    if (Date.parse(c.until) - t > this.durationMs) {
      c.until = new Date(t + this.durationMs).toISOString();
      note = ` Its end was more than ${this.durationMs / 60_000} minutes away (a clock change${this.file ? ` or an edited ${this.file}` : ""}), so it was set to the full duration from now.`;
      this.save();
    }
    const left = Math.ceil((Date.parse(c.until) - t) / 60_000);
    if (!(left > 0)) return undefined;
    // cooldownPath puts the file in the identity's own folder, so the folder's name is the identity's.
    const id = this.file && basename(dirname(this.file));
    note += this.unsaved ?? "";
    if (this.unsaved) this.unsaved = "";
    // A start later than now (a clock set back) is said as now; `since` itself stays, since a clear names it.
    const when = Date.parse(c.since) > t ? new Date(t).toISOString() : c.since;
    return `SITE_COOLDOWN: ${key} refused this browser at ${when} (${c.by}). Requests to it are held for ${left} more minute${left === 1 ? "" : "s"} (until ${c.until}). Leave the site until then, or tell the person${id ? `: they can end it once the site works for them again with \`turno-browser reputation ${id} --clear-cooldown ${key}\` in their own terminal` : ""}.${note}`;
  }

  /** Writes the cool-downs that have not ended, never a clear; a failure is said in the next refusal, never thrown. */
  private save(): void {
    if (!this.file) return;
    for (const [key, c] of this.sites) if (Date.parse(c.until) <= this.now()) this.sites.delete(key);
    try {
      write(this.file, { sites: Object.fromEntries(this.sites) });
    } catch (error) {
      const why = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      this.unsaved ??= ` It could not be kept in ${this.file} (${why}), so it holds until this server stops.`;
    }
  }
}

const at = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const cooldown = (c: Partial<Cooldown> | undefined) => at(c?.until) && at(c?.since) && typeof c?.by === "string";

/** Replaces `file` at once, readable by its owner only. */
function write(file: string, data: object): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/** The `field` map of `file`, none when it is missing; one it cannot read fails loudly, naming the file. */
function read<T>(file: string, field: string, ok: (e: T) => boolean): Record<string, T> {
  let map: unknown;
  try {
    map = (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)[field];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
  if (typeof map !== "object" || !map || Array.isArray(map) || !Object.values(map).every(ok))
    throw new Error(
      `${file} cannot be read as a cool-down file; ${field === "clears" ? "remove it, and the cool-downs it ended hold again until their end" : "remove it and restart the server"}`,
    );
  return map as Record<string, T>;
}
