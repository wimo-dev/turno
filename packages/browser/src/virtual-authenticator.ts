import type { BrowserContext, CDPSession, Page, Request } from "patchright-core";
import { type PasskeyCredential, rpIdCovers } from "./vault.js";

/**
 * Chrome's virtual authenticator, for one sign-in with a passkey from the vault (`browser_login`).
 *
 * The DevTools protocol's WebAuthn domain gives a tab an authenticator of its own: with it, the
 * tab's ceremonies go to that authenticator instead of Chrome's passkey window, the person's
 * Touch ID, phone or security key. So it is put on a tab only for one ceremony, and only on a tab
 * of the vault site:
 *
 * - The tab's top-level page must be on one of the site's origins, and the policy's
 *   `allowedDomains` must allow it (`allowed`). Chrome applies the authenticator to the frames
 *   inside the tab as well, so a sign-in widget in a cross-origin iframe works; Chrome binds each
 *   passkey to its relying party ID, so a frame of another site cannot use one.
 * - It holds only the site's passkeys whose relying party ID covers the host of a frame of the
 *   site's origins in the tab (the same host or a parent of it).
 * - A popup the tab opens (a sign-in window) gets its own authenticator while it is on one of
 *   the site's origins, and loses it when it leaves them.
 * - It signs in once: after the first assertion it stops simulating the user's presence, so a
 *   second request (another frame's, during the redirect that follows) gets no answer.
 * - It goes away when the ceremony settles (`close`), as soon as the tab starts to leave the
 *   site's origins (the request of a top-level navigation; the authenticator is removed first,
 *   before anything else is asked of Chrome), when the tab closes, after `timeoutMs` (60 s), and
 *   with the server: Chrome drops a DevTools session's authenticators when the session ends, so
 *   a crash leaves none behind.
 * - One ceremony per identity and site at a time (`VaultAuthenticators`): a second one would give
 *   Chrome the same sign count, which a site that checks it takes for a cloned authenticator.
 *
 * The private keys go to Chrome in `WebAuthn.addCredential` and come back in its events; nothing
 * here keeps, logs or returns them. Events say what the ceremony did: a sign-in (`asserted`, with
 * the new sign count), the site forgetting a passkey (`deleted`, from
 * `PublicKeyCredential.signalUnknownCredential`) or renaming its user (`updated`). A credential a
 * page creates while the authenticator is on (a registration) is deleted at once: this module
 * signs in, it does not register.
 */

/** What a ceremony reports, by credential ID; never key material. */
interface CeremonyEvents {
  /** A sign-in with this passkey, and the authenticator's sign count after it. */
  asserted(credentialId: string, signCount: number): void;
  /** The site said it does not know this passkey any more. */
  deleted(credentialId: string): void;
  /** The site gave the passkey's user a new name or display name. */
  updated(credentialId: string, userName: string | undefined, displayName: string | undefined): void;
  /** A page created a credential while the authenticator was on; it was deleted. */
  added(): void;
}

export interface CeremonyOptions {
  /** True when the authenticator may serve a page at `url`: an origin of the site the policy allows. */
  allowed(url: string): boolean;
  /**
   * The site's passkeys it still offers, read again each time an authenticator is added, so their
   * sign counts are the vault's latest.
   */
  passkeys(): readonly PasskeyCredential[];
  /** What the authenticator reports for user verification. */
  userVerified: boolean;
  /** Longest the authenticator stays on. */
  timeoutMs?: number;
  events?: Partial<CeremonyEvents>;
  /**
   * A registration: the first credential a page creates is kept and handed here, key included,
   * instead of deleted; any later one is deleted. Its sign-ins are not answered after it.
   */
  register?: (credential: CreatedCredential) => void;
}

/** A credential a page created during a registration, as Chrome reports it. */
export interface CreatedCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
  userName?: string;
  userDisplayName?: string;
}

/** Why a ceremony's authenticators went away. */
export type CeremonyEnd = "done" | "navigated" | "closed" | "timeout" | "server";

/** Longest an authenticator stays on a tab. */
const CEREMONY_TIMEOUT_MS = 60_000;

/** The passkeys of `passkeys` a page on one of these hosts may use. */
export function passkeysFor(passkeys: readonly PasskeyCredential[], hosts: readonly string[]): PasskeyCredential[] {
  return passkeys.filter((p) => !p.revoked && hosts.some((h) => rpIdCovers(p.rpId, h)));
}

/** The hosts of the frames of a tab that are on an allowed origin, its top-level page first. */
export function allowedHosts(page: Page, allowed: (url: string) => boolean): string[] {
  const hosts = new Set<string>();
  for (const frame of page.frames()) {
    const url = frame.url();
    if (!allowed(url)) continue;
    try {
      hosts.add(new URL(url).hostname);
    } catch {
      /* not a URL */
    }
  }
  return [...hosts];
}

/** The authenticator on one tab (or popup). */
interface Attached {
  page: Page;
  /** Undefined until its DevTools session opens. */
  cdp: CDPSession | undefined;
  authenticatorId: string;
  /** The credential IDs it holds, so a credential a page creates is told apart. */
  ids: Set<string>;
  /** Settles when the authenticator is set up, or setting it up gave up. */
  ready: Promise<void>;
}

/**
 * The DEBUG names under which Playwright prints the DevTools protocol or its own channel, where a
 * private key would show; the first one `DEBUG` turns on, or undefined. Same rules as the `debug`
 * package Playwright uses: comma or space separated names, `*` as a wildcard, `-name` to skip one.
 */
export function protocolLogging(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.DEBUG;
  if (!raw) return undefined;
  const on: RegExp[] = [];
  const off: RegExp[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    if (!part) continue;
    const skip = part.startsWith("-");
    const glob = skip ? part.slice(1) : part;
    const re = new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*?")}$`);
    (skip ? off : on).push(re);
  }
  return ["pw:protocol", "pw:channel", "pw:server:channel", "pw:server:metadata"].find(
    (name) => !off.some((re) => re.test(name)) && on.some((re) => re.test(name)),
  );
}

/** `WebAuthn.Credential` of the DevTools protocol, as this module fills it. */
interface ProtocolCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
  backupEligibility: boolean;
  backupState: boolean;
  userName?: string;
  userDisplayName?: string;
}

function toProtocol(p: PasskeyCredential): ProtocolCredential {
  return {
    credentialId: p.credentialId,
    isResidentCredential: p.discoverable,
    rpId: p.rpId,
    privateKey: p.privateKey,
    ...(p.userHandle ? { userHandle: p.userHandle } : {}),
    signCount: p.signCount,
    backupEligibility: p.backup.eligible,
    backupState: p.backup.state,
    ...(p.userName !== undefined ? { userName: p.userName } : {}),
    ...(p.displayName !== undefined ? { userDisplayName: p.displayName } : {}),
  };
}

/** A protocol error's own words, without the method's parameters (it never carries them, but stay sure). */
function protocolError(error: unknown): string {
  const text = String((error as Error)?.message ?? error).split("\n")[0] ?? "";
  return text.replace(/^Protocol error \([^)]*\):\s*/, "").slice(0, 200);
}

/** One ceremony: the authenticators of a tab and its popups, until `close`. */
export class VaultCeremony {
  private readonly attached: Attached[] = [];
  private readonly offs: (() => void)[] = [];
  private closing: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly waiters = new Set<() => void>();
  /** The sign-ins seen, in order. */
  readonly assertions: { credentialId: string; signCount: number }[] = [];
  /** A registration kept its credential (`CeremonyOptions.register`). */
  registered = false;
  /** Why the authenticators went away, once they did. */
  end: CeremonyEnd | undefined;

  constructor(
    readonly page: Page,
    private readonly options: CeremonyOptions,
    private readonly hooks: { hold(page: Page): void; release(page: Page): void; ended(): void },
  ) {}

  /** Resolves on the next sign-in or the end of the ceremony, or after `ms`. */
  async next(ms: number): Promise<void> {
    if (this.end) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }

  /**
   * Puts the authenticator on the tab; throws when Chrome refuses it, and then nothing stays. The
   * tab is watched before the authenticator goes on, and checked again once it is on: a tab that
   * left the site meanwhile ends the ceremony (`end`) instead.
   */
  async start(): Promise<void> {
    const { page } = this;
    this.timer = setTimeout(() => void this.close("timeout"), this.options.timeoutMs ?? CEREMONY_TIMEOUT_MS);
    this.timer.unref?.();
    // The request of a top-level navigation away from the site.
    const leaving = (request: Request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && !this.options.allowed(request.url()))
        void this.close("navigated");
    };
    const navigated = (frame: unknown) => {
      if (frame === page.mainFrame() && !this.options.allowed(page.url())) void this.close("navigated");
    };
    const closed = () => void this.close("closed");
    const popup = (opened: Page) => void this.popup(opened);
    page.on("request", leaving);
    page.on("framenavigated", navigated);
    page.on("close", closed);
    page.on("popup", popup);
    this.offs.push(() => {
      page.off("request", leaving);
      page.off("framenavigated", navigated);
      page.off("close", closed);
      page.off("popup", popup);
    });
    try {
      await this.attach(page);
    } catch (error) {
      if (this.end) return;
      await this.close("done");
      throw error;
    }
    if (page.isClosed()) await this.close("closed");
    else if (!this.options.allowed(page.url())) await this.close("navigated");
  }

  /** A popup of the tab: an authenticator of its own while it is on an allowed origin. */
  private async popup(opened: Page): Promise<void> {
    if (this.end) return;
    if (opened.isClosed()) return;
    const update = async () => {
      if (this.end || opened.isClosed()) return;
      const on = this.attached.find((a) => a.page === opened);
      const fits = this.options.allowed(opened.url());
      // After a sign-in the ceremony is over: a popup opened by the redirect gets nothing.
      if (fits && !on && !this.assertions.length && !this.registered) await this.attach(opened).catch(() => {});
      else if (!fits && on) await this.detach(on);
    };
    const leaving = (request: Request) => {
      if (
        request.isNavigationRequest() &&
        request.frame() === opened.mainFrame() &&
        !this.options.allowed(request.url())
      ) {
        const on = this.attached.find((a) => a.page === opened);
        if (on) void this.detach(on);
      }
    };
    const navigated = (frame: unknown) => {
      if (frame === opened.mainFrame()) void update();
    };
    const closed = () => {
      const on = this.attached.find((a) => a.page === opened);
      if (on) void this.detach(on);
    };
    opened.on("request", leaving);
    opened.on("framenavigated", navigated);
    opened.on("close", closed);
    this.offs.push(() => {
      opened.off("request", leaving);
      opened.off("framenavigated", navigated);
      opened.off("close", closed);
    });
    await update();
  }

  /** An authenticator on `page`, holding the passkeys that fit its frames, as the vault has them now. */
  private attach(page: Page): Promise<void> {
    if (this.end) return Promise.resolve();
    const entry: Attached = { page, cdp: undefined, authenticatorId: "", ids: new Set(), ready: Promise.resolve() };
    this.attached.push(entry);
    this.hooks.hold(page);
    entry.ready = this.setUp(entry);
    return entry.ready;
  }

  /** No request is answered without a person from here on, on any of the ceremony's authenticators. */
  private presenceOff(): void {
    for (const a of this.attached)
      if (a.cdp && a.authenticatorId)
        void a.cdp
          .send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: a.authenticatorId, enabled: false })
          .catch(() => {});
  }

  /** True once the entry was taken away (the ceremony ended, or its page left): stop setting it up. */
  private gone(entry: Attached): boolean {
    return this.end !== undefined || !this.attached.includes(entry);
  }

  private async setUp(entry: Attached): Promise<void> {
    const { page } = entry;
    const cdp = await page.context().newCDPSession(page);
    entry.cdp = cdp;
    if (this.gone(entry)) return;
    const events = this.options.events ?? {};
    const mine = (e: { authenticatorId: string }) => e.authenticatorId === entry.authenticatorId;
    cdp.on("WebAuthn.credentialAsserted", (e) => {
      if (!mine(e)) return;
      // One sign-in: no other request is answered without a person from here on.
      this.presenceOff();
      this.assertions.push({ credentialId: e.credential.credentialId, signCount: e.credential.signCount });
      events.asserted?.(e.credential.credentialId, e.credential.signCount);
      this.wake();
    });
    cdp.on("WebAuthn.credentialDeleted", (e) => {
      if (mine(e) && entry.ids.has(e.credentialId)) events.deleted?.(e.credentialId);
    });
    cdp.on("WebAuthn.credentialUpdated", (e) => {
      if (mine(e) && entry.ids.has(e.credential.credentialId))
        events.updated?.(e.credential.credentialId, e.credential.userName, e.credential.userDisplayName);
    });
    cdp.on("WebAuthn.credentialAdded", (e) => {
      if (!mine(e) || entry.ids.has(e.credential.credentialId)) return;
      if (this.options.register && !this.registered) {
        this.registered = true;
        entry.ids.add(e.credential.credentialId);
        this.presenceOff();
        this.options.register(e.credential);
        this.wake();
        return;
      }
      void cdp
        .send("WebAuthn.removeCredential", {
          authenticatorId: entry.authenticatorId,
          credentialId: e.credential.credentialId,
        })
        .catch(() => {});
      events.added?.();
    });
    try {
      await cdp.send("WebAuthn.enable", { enableUI: false });
      if (this.gone(entry)) return;
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          ctap2Version: "ctap2_1",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: this.options.userVerified,
          automaticPresenceSimulation: true,
          hasPrf: false,
          defaultBackupEligibility: false,
          defaultBackupState: false,
        },
      });
      entry.authenticatorId = authenticatorId;
      // The sign counts the vault has now, and the ones this ceremony saw: never one already used.
      const passkeys = passkeysFor(this.options.passkeys(), allowedHosts(page, this.options.allowed));
      for (const p of passkeys) {
        if (this.gone(entry)) return;
        const seen = this.assertions.filter((a) => a.credentialId === p.credentialId).map((a) => a.signCount);
        entry.ids.add(p.credentialId);
        try {
          await cdp.send("WebAuthn.addCredential", {
            authenticatorId,
            credential: toProtocol({ ...p, signCount: Math.max(p.signCount, ...seen) }),
          });
        } catch (error) {
          throw new Error(`Chrome did not take the passkey "${p.label}": ${protocolError(error)}`);
        }
      }
    } catch (error) {
      if (this.gone(entry)) return;
      if (error instanceof Error && error.message.startsWith("Chrome did not take")) throw error;
      throw new Error(`Chrome refused the virtual authenticator: ${protocolError(error)}`);
    }
  }

  /**
   * Takes one authenticator away: removed first, before anything else is asked of Chrome, so a
   * page that is leaving gets no more answers from it. The sign counts are the ones its
   * `credentialAsserted` events carried.
   */
  private async detach(entry: Attached): Promise<void> {
    const at = this.attached.indexOf(entry);
    if (at < 0) return;
    this.attached.splice(at, 1);
    await entry.ready.catch(() => {});
    const { cdp, authenticatorId, page } = entry;
    if (cdp) {
      if (authenticatorId) await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }).catch(() => {});
      await cdp.send("WebAuthn.disable").catch(() => {});
      await cdp.detach().catch(() => {});
    }
    this.hooks.release(page);
  }

  /** Takes every authenticator of the ceremony away; the first reason given is kept. */
  close(reason: CeremonyEnd): Promise<void> {
    this.end ??= reason;
    this.closing ??= (async () => {
      if (this.timer) clearTimeout(this.timer);
      for (const off of this.offs.splice(0)) off();
      for (const entry of [...this.attached]) await this.detach(entry);
      this.wake();
      this.hooks.ended();
    })();
    return this.closing;
  }
}

/**
 * The vault ceremonies of one browser: which tabs have the vault's authenticator now, so their
 * ceremonies are not handed to the person (`passkey.ts`); one ceremony per tab, and one per
 * identity and site, at a time; and how each tab's page was last loaded, so a page is reloaded for
 * passkey autofill only when that sends no form again.
 */
export class VaultAuthenticators {
  private readonly held = new Map<Page, number>();
  private readonly ceremonies = new Map<VaultCeremony, string>();
  private readonly methods = new WeakMap<Page, string>();

  constructor(context?: BrowserContext) {
    context?.on("request", (request) => {
      try {
        if (!request.isNavigationRequest()) return;
        const frame = request.frame();
        const page = frame.page();
        if (frame === page.mainFrame()) this.methods.set(page, request.method());
      } catch {
        /* a service worker's request has no frame */
      }
    });
  }

  /** True while a tab (or a popup of it) has the vault's authenticator. */
  holds(page: Page): boolean {
    return (this.held.get(page) ?? 0) > 0;
  }

  /** True while any ceremony runs in this browser. */
  get active(): boolean {
    return this.ceremonies.size > 0;
  }

  /** True when the tab's page came from a GET, so reloading it sends no form again. */
  loadedByGet(page: Page): boolean {
    return this.methods.get(page) === "GET";
  }

  /**
   * Starts a ceremony on `page` for the passkeys of `key` (identity and site); throws when one
   * runs on that tab or for that key already, or when Chrome refuses it.
   */
  async open(page: Page, key: string, options: CeremonyOptions): Promise<VaultCeremony> {
    if (this.holds(page)) throw new Error("a sign-in with a passkey runs on this tab already");
    if ([...this.ceremonies.values()].includes(key))
      throw new Error("a sign-in with a passkey of this site runs on another tab now; try again once it ends");
    const ceremony: VaultCeremony = new VaultCeremony(page, options, {
      hold: (p) => this.held.set(p, (this.held.get(p) ?? 0) + 1),
      release: (p) => {
        const n = (this.held.get(p) ?? 1) - 1;
        if (n > 0) this.held.set(p, n);
        else this.held.delete(p);
      },
      ended: () => this.ceremonies.delete(ceremony),
    });
    this.ceremonies.set(ceremony, key);
    await ceremony.start();
    return ceremony;
  }

  /** The server is stopping: every authenticator goes. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.ceremonies.keys()].map((c) => c.close("server")));
    this.ceremonies.clear();
  }
}
