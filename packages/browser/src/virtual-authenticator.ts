import type { CDPSession, Page, Request } from "patchright-core";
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
 * - It goes away when the ceremony settles (`close`), when the tab starts to leave the site's
 *   origins (the request of a top-level navigation, before the next page runs any script), when
 *   the tab closes, after `timeoutMs` (60 s), and with the server: Chrome drops a DevTools
 *   session's authenticators when the session ends, so a crash leaves none behind.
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
  /** The site's passkeys it still offers. */
  passkeys: readonly PasskeyCredential[];
  /** What the authenticator reports for user verification. */
  userVerified: boolean;
  /** Longest the authenticator stays on. */
  timeoutMs?: number;
  events?: Partial<CeremonyEvents>;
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
  cdp: CDPSession;
  authenticatorId: string;
  /** The credential IDs it holds, so a credential a page creates is told apart. */
  ids: Set<string>;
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

  /** Puts the authenticator on the tab; throws when Chrome refuses it, and then nothing stays. */
  async start(): Promise<void> {
    const { page } = this;
    const passkeys = passkeysFor(this.options.passkeys, allowedHosts(page, this.options.allowed));
    try {
      await this.attach(page, passkeys);
    } catch (error) {
      await this.close("done");
      throw error;
    }
    this.timer = setTimeout(() => void this.close("timeout"), this.options.timeoutMs ?? CEREMONY_TIMEOUT_MS);
    this.timer.unref?.();
    // The request of a top-level navigation away from the site: before the next page runs a line.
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
  }

  /** A popup of the tab: an authenticator of its own while it is on an allowed origin. */
  private async popup(opened: Page): Promise<void> {
    if (this.end) return;
    const update = async () => {
      if (this.end || opened.isClosed()) return;
      const on = this.attached.find((a) => a.page === opened);
      const fits = this.options.allowed(opened.url());
      if (fits && !on) {
        const hosts = allowedHosts(opened, this.options.allowed);
        await this.attach(opened, passkeysFor(this.options.passkeys, hosts)).catch(() => {});
      } else if (!fits && on) await this.detach(on);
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

  private async attach(page: Page, passkeys: readonly PasskeyCredential[]): Promise<void> {
    if (this.end) return;
    const cdp = await page.context().newCDPSession(page);
    const entry: Attached = { page, cdp, authenticatorId: "", ids: new Set() };
    this.attached.push(entry);
    this.hooks.hold(page);
    const events = this.options.events ?? {};
    const mine = (e: { authenticatorId: string }) => e.authenticatorId === entry.authenticatorId;
    cdp.on("WebAuthn.credentialAsserted", (e) => {
      if (!mine(e)) return;
      this.assertions.push({ credentialId: e.credential.credentialId, signCount: e.credential.signCount });
      events.asserted?.(e.credential.credentialId, e.credential.signCount);
      this.wake();
    });
    cdp.on("WebAuthn.credentialDeleted", (e) => {
      if (mine(e)) events.deleted?.(e.credentialId);
    });
    cdp.on("WebAuthn.credentialUpdated", (e) => {
      if (mine(e)) events.updated?.(e.credential.credentialId, e.credential.userName, e.credential.userDisplayName);
    });
    cdp.on("WebAuthn.credentialAdded", (e) => {
      if (!mine(e) || entry.ids.has(e.credential.credentialId)) return;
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
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          ctap2Version: "ctap2_1",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: this.options.userVerified,
          automaticPresenceSimulation: true,
          hasPrf: true,
          defaultBackupEligibility: false,
          defaultBackupState: false,
        },
      });
      entry.authenticatorId = authenticatorId;
      for (const p of passkeys) {
        entry.ids.add(p.credentialId);
        try {
          await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: toProtocol(p) });
        } catch (error) {
          throw new Error(`Chrome did not take the passkey "${p.label}": ${protocolError(error)}`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Chrome did not take")) throw error;
      throw new Error(`Chrome refused the virtual authenticator: ${protocolError(error)}`);
    }
  }

  private async detach(entry: Attached): Promise<void> {
    const at = this.attached.indexOf(entry);
    if (at < 0) return;
    this.attached.splice(at, 1);
    const { cdp, authenticatorId, page } = entry;
    if (authenticatorId) {
      // The last check: a sign count the events did not carry (an event lost with a closing tab).
      const held = await cdp
        .send("WebAuthn.getCredentials", { authenticatorId })
        .then((r) => r.credentials)
        .catch(() => []);
      for (const c of held) {
        if (!entry.ids.has(c.credentialId)) continue;
        const seen = this.assertions.find((a) => a.credentialId === c.credentialId);
        if (seen && seen.signCount < c.signCount) {
          seen.signCount = c.signCount;
          this.options.events?.asserted?.(c.credentialId, c.signCount);
        }
      }
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }).catch(() => {});
    }
    await cdp.send("WebAuthn.disable").catch(() => {});
    await cdp.detach().catch(() => {});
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
 * ceremonies are not handed to the person (`passkey.ts`), and one ceremony per tab at a time.
 */
export class VaultAuthenticators {
  private readonly held = new Map<Page, number>();
  private readonly ceremonies = new Set<VaultCeremony>();

  /** True while a tab (or a popup of it) has the vault's authenticator. */
  holds(page: Page): boolean {
    return (this.held.get(page) ?? 0) > 0;
  }

  /** Starts a ceremony on `page`; throws when one runs there already or Chrome refuses it. */
  async open(page: Page, options: CeremonyOptions): Promise<VaultCeremony> {
    if (this.holds(page)) throw new Error("a sign-in with a passkey runs on this tab already");
    const ceremony: VaultCeremony = new VaultCeremony(page, options, {
      hold: (p) => this.held.set(p, (this.held.get(p) ?? 0) + 1),
      release: (p) => {
        const n = (this.held.get(p) ?? 1) - 1;
        if (n > 0) this.held.set(p, n);
        else this.held.delete(p);
      },
      ended: () => this.ceremonies.delete(ceremony),
    });
    this.ceremonies.add(ceremony);
    await ceremony.start();
    return ceremony;
  }

  /** The server is stopping: every authenticator goes. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.ceremonies].map((c) => c.close("server")));
    this.ceremonies.clear();
  }
}
