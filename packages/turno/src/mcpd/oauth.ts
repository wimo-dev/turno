import { createHash, randomBytes } from "node:crypto";
import { type Server as HttpServer, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildDiscoveryUrls,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  isHttpsUrl,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  type AuthorizationServerMetadata,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  OAuthMetadataSchema,
  type OAuthProtectedResourceMetadata,
  type OAuthTokens,
  OpenIdProviderDiscoveryMetadataSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import type { OAuthSettings, RemoteServer } from "../core/manifest.js";
import { type SecretResolver, type SecretStore, unlessDamaged } from "../core/secrets.js";
import { packageInfo } from "../core/version.js";

/**
 * mcpd as the OAuth client of remote MCP servers, following the MCP authorization
 * specification (revision 2026-07-28): protected resource metadata (RFC 9728), authorization
 * server metadata (RFC 8414, OpenID Connect Discovery) with issuer validation, pre-registration,
 * Client ID Metadata Documents or Dynamic Client Registration (RFC 7591), PKCE with S256
 * (RFC 7636), resource indicators (RFC 8707), and issuer identification in the authorization
 * response (RFC 9207). The SDK's building blocks do the HTTP; the checks the SDK leaves out
 * (issuer echo, PKCE advertised, `iss`, HTTPS endpoints) are here.
 *
 * Tokens live only in the secret store (one item per server variant) and in mcpd's memory.
 * They are never written to a file, a log line or command output.
 */

/** Seconds before `expires_at` when an access token already counts as expired. */
const EXPIRY_SKEW_MS = 60_000;
/** How long mcpd trusts its copy of a login before it looks at the secret store again. */
const RECHECK_MS = 60_000;
const CALLBACK_PATH = "/callback";
/** Longest wait for one request to a server during discovery, refresh or revocation. */
const FETCH_TIMEOUT_MS = 10_000;
/**
 * How long a `turno mcp logout` mark holds when the item never changes: a logout that failed
 * after mcpd answered (a refused removal, Ctrl-C) must not keep a login that is still in the
 * store refused for good.
 */
const LOGOUT_MARK_MS = 60_000;

/** `fetchFn` with a time limit on every request that has no signal of its own. */
function timed(fetchFn: FetchLike): FetchLike {
  return (url, init) => fetchFn(url, init?.signal ? init : { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

/** Secret store item that holds the login of one server variant. */
export function oauthService(server: string, variant: string): string {
  return `turno/oauth/${server}@${variant}`;
}

/** What `turno mcp login` passes to an authorization server about turno. */
function clientMetadata(redirectUri: string, scope?: string): OAuthClientMetadata & { application_type: string } {
  return {
    client_name: "turno",
    client_uri: "https://github.com/wimo-dev/turno-browser",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    // The MCP spec asks for it with DCR: a CLI on a loopback redirect is a native application.
    application_type: "native",
    software_id: "turno",
    software_version: packageInfo().version,
    ...(scope ? { scope } : {}),
  };
}

export interface StoredTokens {
  access_token: string;
  token_type: string;
  refresh_token?: string;
  scope?: string;
  /** Milliseconds since the epoch; absent when the server gave no expires_in. */
  expires_at?: number;
}

type Registration = "pre-registered" | "metadata-document" | "dynamic";

/** The JSON kept in one secret store item (one line, so the Keychain store can take it). */
export interface OAuthRecord {
  v: 1;
  /** The authorization server's issuer: client and tokens are bound to it. */
  issuer: string;
  /** RFC 8707 resource the tokens are for (the MCP server's canonical URI). */
  resource: string;
  /** Scopes asked for at login, kept so a step-up login can add to them. */
  scope?: string;
  registration: Registration;
  /** Client information; for a pre-registered client only its id (the secret stays in mcp.toml). */
  client: OAuthClientInformationMixed;
  /** Absent once the authorization server rejected the refresh token: a login is needed. */
  tokens?: StoredTokens;
  savedAt: number;
}

export function parseRecord(raw: string | undefined): OAuthRecord | undefined {
  if (!raw) return undefined;
  try {
    const r = JSON.parse(raw) as OAuthRecord;
    return r && r.v === 1 && typeof r.issuer === "string" && r.client && typeof r.client.client_id === "string"
      ? r
      : undefined;
  } catch {
    return undefined;
  }
}

/** The OAuth error a session raises when nobody can fix it but the user, with the command to run. */
export class LoginRequiredError extends Error {
  constructor(server: string, variant: string, why: string) {
    const who = variant === "default" ? "" : ` --profile ${variant}`;
    super(
      `${server}${variant === "default" ? "" : `@${variant}`} needs a login (${why}): run turno mcp login ${server}${who}`,
    );
    this.name = "LoginRequiredError";
  }
}

export class OAuthFlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthFlowError";
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isLoopbackUrl(url: string | URL): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
}

/** HTTPS, or plain HTTP on the loopback interface (local servers and tests). */
function requireSecure(url: string, what: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new OAuthFlowError(`${what} is not a URL: ${url}`);
  }
  if (u.protocol !== "https:" && !isLoopbackUrl(u)) throw new OAuthFlowError(`${what} must use https: ${url}`);
}

/** Error text with every known secret value replaced, cut to one short line. */
function scrub(message: string, secrets: (string | undefined)[]): string {
  let out = message;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("[redacted]");
  out = out.replace(/\s+/g, " ").trim();
  return out.length > 300 ? `${out.slice(0, 297)}...` : out;
}

export interface Discovery {
  resourceMetadata: OAuthProtectedResourceMetadata;
  /** The `resource` parameter, sent verbatim (RFC 8707). */
  resource: string;
  /** The selected authorization server's issuer identifier. */
  issuer: string;
  metadata: AuthorizationServerMetadata;
  /** Scope from the 401 challenge, when the probe got one. */
  challengeScope?: string;
}

/** RFC 7009 endpoint; OAuth metadata has it, the OpenID type does not declare it. */
function revocationEndpoint(m: AuthorizationServerMetadata): string | undefined {
  const v = (m as { revocation_endpoint?: unknown }).revocation_endpoint;
  return typeof v === "string" ? v : undefined;
}

function sameIssuer(advertised: string, used: string): boolean {
  // RFC 8414 section 3.3: identical. A lone trailing slash on a pathless issuer builds the same
  // well-known URL, so it is the one difference tolerated.
  if (advertised === used) return true;
  const strip = (s: string) => (s.endsWith("/") && new URL(s).pathname === "/" ? s.slice(0, -1) : s);
  try {
    return strip(advertised) === strip(used);
  } catch {
    return false;
  }
}

/** Whether `resource` is a path above `url` on the same origin (what the SDK's check used to accept). */
function isParentPath(resource: string, url: URL): boolean {
  try {
    const r = new URL(resource);
    const dir = r.pathname.endsWith("/") ? r.pathname : `${r.pathname}/`;
    return r.origin === url.origin && url.pathname.startsWith(dir) && url.pathname.length > dir.length;
  } catch {
    return false;
  }
}

/** Path of the protected resource metadata at the root of an origin (RFC 9728 section 3). */
const ROOT_PRM_PATH = "/.well-known/oauth-protected-resource";

/**
 * RFC 9728 section 3.3: a `resource` is used only when it is identical to the resource
 * identifier. URLs are compared as parsed, so an empty path and "/" are the same (RFC 3986
 * section 6.2.3), and a lone trailing slash on the path is tolerated: MCP treats both forms as
 * the server's canonical URI, and the SDK's check accepted them. Anything else differs.
 */
function sameResource(resource: string, identifier: string | URL): boolean {
  const norm = (u: URL) => {
    const c = new URL(u.href);
    c.hash = "";
    if (c.pathname.length > 1 && c.pathname.endsWith("/")) c.pathname = c.pathname.slice(0, -1);
    return c.href;
  };
  try {
    return norm(new URL(resource)) === norm(new URL(identifier));
  } catch {
    return false;
  }
}

/**
 * The resource identifiers a protected resource's `resource` may name (RFC 9728 section 3.3):
 * the URL of the MCP server, which is the request URL when the metadata URL came from the 401
 * and the identifier the well-known URL was built from with path-aware discovery; and, when the
 * metadata was served at the root well-known URL of the server's own origin, the origin it was
 * built from. The origin is taken there also when the 401 named that URL, where section 3.3 asks
 * for the request URL: servers that protect a whole origin publish their metadata this way, and
 * it names no resource but the origin the server lives on. A parent path is never one of them
 * (the SDK's checkResourceAllowed accepts one).
 */
function resourceIdentifiers(serverUrl: string, servedFrom: string | undefined): URL[] {
  const server = resourceUrlFromServerUrl(serverUrl);
  const out = [server];
  if (servedFrom) {
    try {
      const at = new URL(servedFrom);
      if (at.origin === server.origin && at.pathname === ROOT_PRM_PATH) out.push(new URL(server.origin));
    } catch {
      /* not a URL: only the server URL counts */
    }
  }
  return out;
}

/**
 * Authorization server metadata, from the well-known URLs in the order the spec gives (RFC 8414
 * first, then OpenID Connect Discovery). The document's `issuer` must be the one the URL was
 * built from, and it must advertise PKCE with S256; otherwise turno refuses to go on.
 */
async function authorizationServerMetadata(
  issuer: string,
  untimed: FetchLike = fetch,
): Promise<AuthorizationServerMetadata> {
  const fetchFn = timed(untimed);
  requireSecure(issuer, "the authorization server");
  for (const { url, type } of buildDiscoveryUrls(issuer)) {
    let res: Response;
    try {
      res = await fetchFn(url, {
        headers: { Accept: "application/json", "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION },
        redirect: "error",
      });
    } catch (err) {
      throw new OAuthFlowError(`cannot reach the authorization server at ${url.origin}: ${(err as Error).message}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status < 500) continue;
      throw new OAuthFlowError(`HTTP ${res.status} from ${url.href}`);
    }
    const parsed = (type === "oauth" ? OAuthMetadataSchema : OpenIdProviderDiscoveryMetadataSchema).safeParse(
      await res.json().catch(() => null),
    );
    if (!parsed.success) throw new OAuthFlowError(`${url.href} is not valid authorization server metadata`);
    const m = parsed.data as AuthorizationServerMetadata;
    if (!sameIssuer(m.issuer, issuer)) {
      throw new OAuthFlowError(
        `the metadata at ${url.href} names issuer ${m.issuer}, not ${issuer}; refusing to use it (RFC 8414 section 3.3)`,
      );
    }
    if (!m.code_challenge_methods_supported?.includes("S256")) {
      throw new OAuthFlowError(
        `the authorization server ${issuer} does not advertise PKCE with S256 (code_challenge_methods_supported); refusing to go on`,
      );
    }
    if (!m.response_types_supported.includes("code"))
      throw new OAuthFlowError(`the authorization server ${issuer} does not support the authorization code flow`);
    for (const [k, v] of Object.entries({
      authorization_endpoint: m.authorization_endpoint,
      token_endpoint: m.token_endpoint,
      registration_endpoint: m.registration_endpoint,
      revocation_endpoint: revocationEndpoint(m),
    })) {
      if (typeof v === "string") requireSecure(v, k);
    }
    return m;
  }
  throw new OAuthFlowError(`no authorization server metadata found for ${issuer}`);
}

/** POST an unauthenticated initialize to learn the 401 challenge (resource_metadata, scope). */
async function probe(
  serverUrl: string,
  fetchFn: FetchLike,
): Promise<{ status: number; resourceMetadataUrl?: URL; scope?: string }> {
  let res: Response;
  try {
    res = await fetchFn(serverUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "turno-mcpd", version: packageInfo().version },
        },
      }),
      redirect: "error",
    });
  } catch (err) {
    throw new OAuthFlowError(`cannot reach ${serverUrl}: ${(err as Error).message}`);
  }
  const params = res.status === 401 ? extractWWWAuthenticateParams(res) : {};
  await res.body?.cancel().catch(() => {});
  return { status: res.status, ...params };
}

/**
 * Find the authorization server of an MCP server. With `challenge`, first send an
 * unauthenticated request and use the resource_metadata URL and scope of its 401; without one
 * (refresh), go straight to the well-known URLs.
 */
async function discover(
  server: RemoteServer,
  untimed: FetchLike = fetch,
  challenge = false,
): Promise<Discovery & { unprotected?: boolean }> {
  const fetchFn = timed(untimed);
  requireSecure(server.url, `${server.name}'s url`);
  let resourceMetadataUrl: URL | undefined;
  let challengeScope: string | undefined;
  if (challenge) {
    const p = await probe(server.url, fetchFn);
    if (p.status >= 200 && p.status < 300) return { unprotected: true } as Discovery & { unprotected: true };
    resourceMetadataUrl = p.resourceMetadataUrl;
    challengeScope = p.scope;
  }
  let resourceMetadata: OAuthProtectedResourceMetadata;
  // Which URL answered: the identifier the resource must match depends on it.
  let servedFrom: string | undefined;
  const watched: FetchLike = async (url, init) => {
    const res = await fetchFn(url, init);
    if (res.ok) servedFrom = String(url);
    return res;
  };
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(
      server.url,
      resourceMetadataUrl ? { resourceMetadataUrl } : {},
      watched,
    );
  } catch (err) {
    throw new OAuthFlowError(
      `${server.name} does not publish OAuth protected resource metadata (RFC 9728): ${(err as Error).message}`,
    );
  }
  const identifiers = resourceIdentifiers(server.url, servedFrom);
  if (!identifiers.some((id) => sameResource(resourceMetadata.resource, id))) {
    throw new OAuthFlowError(
      `${server.name}: the protected resource metadata${servedFrom ? ` at ${servedFrom}` : ""} names the resource ${resourceMetadata.resource}, not ${identifiers.map((u) => u.href).join(" or ")}; refusing it (RFC 9728 section 3.3)`,
    );
  }
  const listed = resourceMetadata.authorization_servers ?? [];
  if (!listed.length)
    throw new OAuthFlowError(`${server.name}: the protected resource metadata lists no authorization server`);
  const wanted = server.oauth?.authorizationServer;
  const issuer = wanted ? listed.find((a) => sameIssuer(a, wanted)) : listed[0];
  if (!issuer)
    throw new OAuthFlowError(`${server.name}: authorization_server ${wanted} is not one of ${listed.join(", ")}`);
  const metadata = await authorizationServerMetadata(issuer, fetchFn);
  return {
    resourceMetadata,
    resource: resourceMetadata.resource,
    issuer,
    metadata,
    ...(challengeScope ? { challengeScope } : {}),
  };
}

/** Space-separated union, keeping the first order. */
function unionScopes(...lists: (string | undefined)[]): string | undefined {
  const out: string[] = [];
  for (const l of lists) for (const s of (l ?? "").split(/\s+/)) if (s && !out.includes(s)) out.push(s);
  return out.length ? out.join(" ") : undefined;
}

/** Scope selection of the spec: configured, else the 401 challenge, else scopes_supported. */
function selectScope(
  d: Discovery,
  settings: OAuthSettings | undefined,
  extra?: string,
  previous?: string,
): string | undefined {
  const base = settings?.scope ?? d.challengeScope ?? d.resourceMetadata.scopes_supported?.join(" ");
  let scope = unionScopes(previous, base, extra);
  // Refresh tokens are not a resource scope; ask for offline_access only when the server lists it.
  if (scope && d.metadata.scopes_supported?.includes("offline_access")) scope = unionScopes(scope, "offline_access");
  return scope;
}

function toStored(t: OAuthTokens, now: number): StoredTokens {
  return {
    access_token: t.access_token,
    token_type: t.token_type,
    ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
    ...(t.scope ? { scope: t.scope } : {}),
    ...(typeof t.expires_in === "number" && Number.isFinite(t.expires_in)
      ? { expires_at: now + t.expires_in * 1000 }
      : {}),
  };
}

/** The client information to present: pre-registered ones get their secret from mcp.toml at use time. */
async function clientFor(
  rec: OAuthRecord,
  settings: OAuthSettings | undefined,
  resolve: SecretResolver,
): Promise<OAuthClientInformationMixed> {
  if (rec.registration !== "pre-registered") return rec.client;
  return {
    client_id: rec.client.client_id,
    ...(settings?.clientSecret ? { client_secret: await resolve(settings.clientSecret) } : {}),
  };
}

// login ----------------------------------------------------------------------------------------

export interface LoginOptions {
  server: RemoteServer;
  variant: string;
  store: SecretStore;
  resolve: SecretResolver;
  /** Hands the authorization URL to the user (browser, or printed); `redirectUri` is where the answer comes back. */
  open: (url: string, redirectUri: string) => void | Promise<void>;
  /**
   * Takes the redirect address pasted by the person, for a browser on another machine whose
   * redirect to 127.0.0.1 lands nowhere. Called once the link is out; `submit` returns why a
   * text is not this login's redirect address (undefined when it is taken as the answer).
   * Returns how to stop reading, called as soon as an answer arrives either way.
   */
  paste?: (submit: (text: string) => string | undefined) => () => void;
  /** Loopback port for the redirect, instead of callback_port in mcp.toml or a free one. */
  callbackPort?: number;
  /** Scopes to add to what is selected (step-up). */
  scope?: string;
  fetchFn?: FetchLike;
  /** How long to wait for the browser to come back (default 5 minutes). */
  timeoutMs?: number;
  now?: () => number;
  /** Plan only: discovery and registration choice, no browser, nothing stored. */
  dryRun?: boolean;
}

export interface LoginResult {
  issuer: string;
  registration: Registration;
  scope?: string;
  redirectUri?: string;
  expiresAt?: number;
  refreshToken: boolean;
  service: string;
  /** Dry run: what would happen. */
  planned?: boolean;
}

interface Callback {
  port: number;
  redirectUri: string;
  /** Resolves with the first answer: a request to the callback path, or a delivered paste. */
  wait: (timeoutMs: number) => Promise<URLSearchParams>;
  /** Hands in an answer that came another way (the pasted redirect address). */
  deliver: (q: URLSearchParams) => void;
  close: () => Promise<void>;
}

/** A one-shot HTTP listener on 127.0.0.1 (RFC 8252 section 7.3, loopback IP literal). */
async function callbackServer(port: number): Promise<Callback> {
  let deliver!: (q: URLSearchParams) => void;
  const got = new Promise<URLSearchParams>((r) => {
    deliver = r;
  });
  const srv: HttpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(
      "<!doctype html><title>turno</title><p>turno received the answer. You can close this tab and go back to the terminal.</p>",
    );
    deliver(url.searchParams);
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve());
  });
  const actual = (srv.address() as AddressInfo).port;
  return {
    port: actual,
    redirectUri: `http://127.0.0.1:${actual}${CALLBACK_PATH}`,
    wait: (timeoutMs) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new OAuthFlowError(`no answer from the browser within ${Math.round(timeoutMs / 1000)}s`)),
          timeoutMs,
        );
        void got.then((q) => {
          clearTimeout(t);
          resolve(q);
        });
      }),
    deliver,
    close: () =>
      new Promise((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

/**
 * The answer in a pasted redirect address, or why the text is not one. Only this login's own
 * redirect URI (same origin and path) with a query is taken; the answer then goes through the
 * same checks as one that reached the callback. The text itself is never repeated: it can hold
 * the authorization code.
 */
function pastedAnswer(text: string, redirectUri: string): URLSearchParams | string {
  const expected = new URL(redirectUri);
  const start = `${expected.origin}${expected.pathname}?`;
  const trimmed = text.trim();
  let url: URL | undefined;
  try {
    // A copy without the scheme (127.0.0.1:<port>/callback?...) is still the address.
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    url = undefined;
  }
  if (!url || url.origin !== expected.origin || url.pathname !== expected.pathname)
    return `That is not the address this login waits for. Paste the whole address of the page the browser ended on; it starts with ${start}`;
  if (!url.search || url.search === "?")
    return `That address stops before the answer. Copy all of it, with everything after ${start}`;
  return url.searchParams;
}

function listenError(port: number, err: unknown, source: string | undefined): OAuthFlowError {
  const e = err as NodeJS.ErrnoException;
  if (e?.code === "EADDRINUSE" && source)
    return new OAuthFlowError(
      `port ${port} on 127.0.0.1 is already in use, so the browser's answer cannot come back there; free it or choose another port (${source})`,
    );
  return new OAuthFlowError(
    `cannot listen on 127.0.0.1:${port} for the browser's answer: ${e?.message ?? String(err)}`,
  );
}

function portOf(uris: unknown): number | undefined {
  if (!Array.isArray(uris)) return undefined;
  for (const u of uris) {
    try {
      const url = new URL(String(u));
      if (url.hostname === "127.0.0.1" && url.port) return Number(url.port);
    } catch {
      /* not a URL */
    }
  }
  return undefined;
}

/**
 * RFC 9207 section 2.4, as the MCP spec tabulates it: a present `iss` must equal the issuer
 * (simple string comparison); an absent one is refused only when the server says it sends it.
 * The issuer is the one in the server's metadata, which is what it puts in `iss`; the form the
 * protected resource listed is taken too. The two can differ only by the trailing slash of a
 * pathless issuer (sameIssuer), so no other value gets through.
 */
export function checkIssuerParam(q: URLSearchParams, issuer: string, metadata: AuthorizationServerMetadata): void {
  const iss = q.get("iss");
  const advertised =
    (metadata as { authorization_response_iss_parameter_supported?: unknown })
      .authorization_response_iss_parameter_supported === true;
  if (iss !== null) {
    if (iss !== issuer && !(iss === metadata.issuer && sameIssuer(metadata.issuer, issuer)))
      throw new OAuthFlowError(
        `the authorization response came from issuer ${iss}, not ${issuer}; refusing it (RFC 9207)`,
      );
    return;
  }
  if (advertised)
    throw new OAuthFlowError(
      `the authorization response has no iss although ${issuer} advertises it; refusing it (RFC 9207)`,
    );
}

/**
 * `turno mcp login`: discovery, client registration, PKCE authorization code flow on a loopback
 * redirect, token exchange, and one write to the secret store.
 */
export async function login(o: LoginOptions): Promise<LoginResult> {
  const fetchFn = o.fetchFn ?? fetch;
  const now = o.now ?? Date.now;
  const settings = o.server.oauth;
  const service = oauthService(o.server.name, o.variant);
  const d = await discover(o.server, fetchFn, true);
  if (d.unprotected)
    throw new OAuthFlowError(
      `${o.server.name} answered without asking for authorization; it needs no login (remove auth = "oauth")`,
    );
  // A login that cannot be read (damaged Keychain parts) is replaced like a missing one.
  const previous = parseRecord(await o.store.get(service).catch(unlessDamaged));
  const sameAs = previous && sameIssuer(previous.issuer, d.issuer) ? previous : undefined;
  const scope = selectScope(d, settings, o.scope, o.scope ? sameAs?.scope : undefined);

  // Registration, in the spec's order: pre-registered, metadata document, dynamic.
  let registration: Registration;
  if (settings?.clientId) registration = "pre-registered";
  else if (d.metadata.client_id_metadata_document_supported === true && settings?.clientMetadataUrl)
    registration = "metadata-document";
  else if (d.metadata.registration_endpoint) registration = "dynamic";
  else {
    throw new OAuthFlowError(
      `${d.issuer} offers neither dynamic client registration nor client ID metadata documents that turno can use; register a client there and set client_id under [server.${o.server.name}.oauth]`,
    );
  }
  if (registration === "metadata-document" && !isHttpsUrl(settings?.clientMetadataUrl)) {
    throw new OAuthFlowError(`client_metadata_url must be an https URL with a path`);
  }
  if (o.dryRun)
    return { issuer: d.issuer, registration, ...(scope ? { scope } : {}), refreshToken: false, service, planned: true };

  // Reuse the port of an earlier dynamic registration, so its exact redirect URI still matches.
  const reusable = registration === "dynamic" && sameAs?.registration === "dynamic" ? sameAs.client : undefined;
  // A fixed port (--port, then callback_port) wins; a reused client whose port differs is registered again.
  const fixedPort = o.callbackPort ?? settings?.callbackPort;
  const portSource =
    o.callbackPort !== undefined
      ? "--port"
      : settings?.callbackPort !== undefined
        ? "callback_port in mcp.toml"
        : undefined;
  const wantedPort = fixedPort ?? portOf((reusable as { redirect_uris?: unknown } | undefined)?.redirect_uris) ?? 0;
  let cb: Callback;
  try {
    cb = await callbackServer(wantedPort);
  } catch (err) {
    if (fixedPort !== undefined || wantedPort === 0) throw listenError(wantedPort, err, portSource);
    cb = await callbackServer(0);
  }
  let stopPaste: (() => void) | undefined;
  try {
    let client: OAuthClientInformationMixed;
    if (registration === "pre-registered") {
      client = { client_id: settings!.clientId! };
    } else if (registration === "metadata-document") {
      client = { client_id: settings!.clientMetadataUrl! };
    } else if (reusable && portOf((reusable as { redirect_uris?: unknown }).redirect_uris) === cb.port) {
      client = reusable;
    } else {
      try {
        client = await registerClient(d.issuer, {
          metadata: d.metadata,
          clientMetadata: clientMetadata(cb.redirectUri, scope),
          ...(scope ? { scope } : {}),
          fetchFn,
        });
      } catch (err) {
        throw new OAuthFlowError(
          `dynamic client registration at ${d.issuer} failed: ${scrub((err as Error).message, [])}`,
        );
      }
    }
    const presented = await clientFor({ registration, client } as OAuthRecord, settings, o.resolve);
    const state = randomBytes(32).toString("base64url");
    const { authorizationUrl, codeVerifier } = await startAuthorization(d.issuer, {
      metadata: d.metadata,
      clientInformation: presented,
      redirectUrl: cb.redirectUri,
      ...(scope ? { scope } : {}),
      state,
      resource: d.resource,
    });
    await o.open(authorizationUrl.href, cb.redirectUri);
    const redirectUri = cb.redirectUri;
    stopPaste = o.paste?.((text) => {
      const answer = pastedAnswer(text, redirectUri);
      if (typeof answer === "string") return answer;
      cb.deliver(answer);
      return undefined;
    });
    // Whichever comes first, the browser at the callback or the pasted address, is the answer.
    const q = await cb.wait(o.timeoutMs ?? 5 * 60_000);
    stopPaste?.();
    // The issuer check comes first: on a mismatch nothing in the response is acted on or shown.
    checkIssuerParam(q, d.issuer, d.metadata);
    if (q.get("state") !== state)
      throw new OAuthFlowError("the authorization response has a different state; refusing it");
    const error = q.get("error");
    if (error)
      throw new OAuthFlowError(
        `the authorization server answered ${error}${q.get("error_description") ? `: ${scrub(q.get("error_description")!, [])}` : ""}`,
      );
    const code = q.get("code");
    if (!code) throw new OAuthFlowError("the authorization response has no code");
    let tokens: OAuthTokens;
    try {
      tokens = await exchangeAuthorization(d.issuer, {
        metadata: d.metadata,
        clientInformation: presented,
        authorizationCode: code,
        codeVerifier,
        redirectUri: cb.redirectUri,
        resource: d.resource,
        fetchFn,
      });
    } catch (err) {
      throw new OAuthFlowError(
        `the token request failed: ${scrub((err as Error).message, [code, codeVerifier, presented.client_secret])}`,
      );
    }
    const at = now();
    const rec: OAuthRecord = {
      v: 1,
      issuer: d.issuer,
      resource: d.resource,
      ...(scope ? { scope } : {}),
      registration,
      client: registration === "pre-registered" ? { client_id: client.client_id } : client,
      tokens: toStored(tokens, at),
      savedAt: at,
    };
    await o.store.set(service, JSON.stringify(rec));
    return {
      issuer: d.issuer,
      registration,
      ...(scope ? { scope } : {}),
      redirectUri: cb.redirectUri,
      ...(rec.tokens?.expires_at ? { expiresAt: rec.tokens.expires_at } : {}),
      refreshToken: Boolean(rec.tokens?.refresh_token),
      service,
    };
  } finally {
    stopPaste?.();
    await cb.close();
  }
}

/**
 * Best-effort RFC 7009 revocation of a record's refresh token (else its access token).
 * Returns why it did not revoke, or undefined when the server accepted it.
 */
export async function revoke(
  server: RemoteServer,
  rec: OAuthRecord,
  resolve: SecretResolver,
  fetchFn: FetchLike = fetch,
): Promise<string | undefined> {
  const token = rec.tokens?.refresh_token ?? rec.tokens?.access_token;
  if (!token) return "no token to revoke";
  try {
    const metadata = await authorizationServerMetadata(rec.issuer, fetchFn);
    const endpoint = revocationEndpoint(metadata);
    if (!endpoint) return "the authorization server has no revocation endpoint";
    const client = await clientFor(rec, server.oauth, resolve);
    const body = new URLSearchParams({
      token,
      token_type_hint: rec.tokens?.refresh_token ? "refresh_token" : "access_token",
      client_id: client.client_id,
    });
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (client.client_secret)
      headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64")}`;
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    return res.ok ? undefined : `the revocation endpoint answered HTTP ${res.status}`;
  } catch (err) {
    return scrub((err as Error).message, [token]);
  }
}

// mcpd side ------------------------------------------------------------------------------------

export interface SessionOptions {
  /** The secret store; undefined when the machine has none. */
  store: () => SecretStore | undefined;
  resolve: SecretResolver;
  fetchFn?: FetchLike;
  now?: () => number;
  /** Diagnostics without secrets (mcpd writes them to the server's log). */
  log?: (line: string) => void;
  /** How long a login read from the store is trusted before it is read again (default 60 s). */
  recheckMs?: number;
}

/** A fingerprint of a stored value, so mcpd can tell whether someone else changed the item. */
function fp(raw: string | undefined): string {
  return raw === undefined ? "-" : createHash("sha256").update(raw).digest("hex");
}

/** The token a revocation sends: the refresh token, else the access token (as `revoke`). */
function revocable(t: StoredTokens | undefined): string | undefined {
  return t?.refresh_token ?? t?.access_token;
}

/** Tokens that exist only in mcpd's memory and would be lost if it stopped now. */
export interface UnsavedLogin {
  label: string;
  /**
   * True when the refresh token in the secret store is spent (it was rotated), so the next
   * refresh needs a new login; false when the store's refresh token still works.
   */
  loginNeeded: boolean;
}

/** What mcpd did with the tokens it held when `turno mcp logout` asked. */
export interface LogoutResult {
  /** Tokens mcpd held that the secret store did not have, revoked at the authorization server. */
  revoked: number;
  /** Why some of them could not be revoked. */
  failed: string[];
}

/**
 * The login of one server variant inside mcpd: hands out a valid access token, refreshes it
 * when it expires or the server answers 401, and writes a rotated refresh token to the secret
 * store before the new access token is used. When that write fails, the new tokens stay in
 * memory (the old refresh token is already spent) and the write is retried on every later use;
 * a login or logout made meanwhile with `turno mcp login/logout` wins over them.
 *
 * Every write is a compare-and-swap against what mcpd last read or wrote: when the item changed
 * in between (a `turno mcp login` or `logout` while a refresh was on the wire), the refresh
 * result is dropped and the item is left as the other command wrote it. The secret stores have
 * no atomic compare-and-swap, so the read and the write are two steps; a login that writes in
 * the moment between them is the one case left, and `turno mcp logout` closes it for itself by
 * asking mcpd first (`logout` below).
 */
export class OAuthSession {
  private rec?: OAuthRecord;
  /** Fingerprint of what the store held when mcpd last read or wrote it. */
  private seen?: string;
  /** The refresh token in the store at that point, to tell whether a pending one was rotated. */
  private storedRefresh?: string;
  /** Set by `logout`: the store item mcpd no longer uses, until the item changes or the mark expires. */
  private loggedOut?: { item: string; until: number };
  /** Counts `turno mcp login` notices, so a logout queued before one does not mark the new login. */
  private logins = 0;
  /** Whether tokens a refresh got after the item was removed are revoked (false after `logout --no-revoke`). */
  private revokeDropped = true;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private unpersisted = false;
  private discovery?: Discovery;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(
    readonly name: string,
    readonly variant: string,
    private readonly opts: SessionOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  get service(): string {
    return oauthService(this.name, this.variant);
  }

  /** True while rotated tokens exist only in memory. */
  get pendingWrite(): boolean {
    return this.unpersisted;
  }

  /**
   * `turno mcp login` wrote a new login: stop trusting the copy in memory, so the next request
   * reads the store at once instead of up to a minute later.
   */
  forget(): void {
    this.checkedAt = Number.NEGATIVE_INFINITY;
    this.logins++;
    this.revokeDropped = true;
  }

  /**
   * `turno mcp logout`, before it reads and removes the item. Runs after any refresh in flight,
   * whose tokens are then in the store where logout finds and revokes them. mcpd then stops
   * using the item as it is now (until it changes: removed, or a new login), so no refresh can
   * start from it while logout works, and revokes tokens it holds that the store does not have
   * (unsaved rotated ones) when `revokeWith` gives the server to revoke them at.
   */
  logout(revokeWith: RemoteServer | undefined): Promise<LogoutResult> {
    // Taken when the request arrives, not when its turn comes: a login noticed in between wins.
    const logins = this.logins;
    this.revokeDropped = revokeWith !== undefined;
    return this.serial(async () => {
      if (this.logins !== logins) return { revoked: 0, failed: [] };
      const held = this.rec;
      let mark = this.seen ?? fp(undefined);
      let stored: OAuthRecord | undefined;
      let readable = false;
      try {
        const store = this.opts.store();
        if (store) {
          const raw = await store.get(this.service);
          mark = fp(raw);
          stored = parseRecord(raw);
          readable = true;
        }
      } catch {
        /* the store cannot be read: mark what mcpd saw last, and revoke all it holds */
      }
      this.loggedOut = { item: mark, until: this.now() + LOGOUT_MARK_MS };
      this.seen = mark;
      this.rec = undefined;
      this.storedRefresh = undefined;
      this.unpersisted = false;
      this.checkedAt = Number.NEGATIVE_INFINITY;
      const token = revocable(held?.tokens);
      const result: LogoutResult = { revoked: 0, failed: [] };
      if (!held || !token || (readable && token === revocable(stored?.tokens))) return result;
      if (!revokeWith) return result;
      const why = await revoke(revokeWith, held, this.opts.resolve, this.opts.fetchFn);
      if (why) result.failed.push(why);
      else result.revoked++;
      this.opts.log?.(
        `${this.label}: logged out; ${why ? `could not revoke the OAuth token mcpd held that was not saved (${why})` : "revoked the OAuth token mcpd held that was not saved"}`,
      );
      return result;
    });
  }

  /** What would be lost if mcpd stopped now (undefined: nothing). */
  unsaved(): UnsavedLogin | undefined {
    // A record without tokens only says the server refused the stored refresh token; the next
    // mcpd learns the same from the server, so nothing is lost.
    if (!this.unpersisted || !this.rec?.tokens) return undefined;
    const kept = this.rec.tokens.refresh_token;
    return { label: this.label, loginNeeded: !kept || kept !== this.storedRefresh };
  }

  /**
   * mcpd is stopping: one last try to save rotated tokens that exist only in memory (a login
   * or logout made meanwhile still wins). Returns what could not be saved and is lost with this
   * process.
   */
  flush(): Promise<UnsavedLogin | undefined> {
    return this.serial(async () => {
      if (!this.unpersisted || !this.rec) return undefined;
      try {
        await this.load(true);
      } catch {
        /* the store cannot be read: the tokens stay unsaved */
      }
      const lost = this.unsaved();
      if (!lost) return undefined;
      this.opts.log?.(
        lost.loginNeeded
          ? `${this.label}: mcpd stopped before the secret store accepted the rotated OAuth tokens; the refresh token in the store is spent, so the next refresh needs a new login`
          : `${this.label}: mcpd stopped before the secret store accepted the refreshed OAuth tokens; the refresh token in the store still works, so no new login is needed`,
      );
      return lost;
    });
  }

  private get label(): string {
    return `${this.name}${this.variant === "default" ? "" : `@${this.variant}`}`;
  }

  /** Run one at a time: two calls that see an expired token must not both spend the refresh token. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private requireStore(): SecretStore {
    const store = this.opts.store();
    if (!store)
      throw new LoginRequiredError(this.name, this.variant, "this machine has no secret store to keep the login in");
    return store;
  }

  /** Take what the store holds as the current login. */
  private adopt(raw: string | undefined): void {
    this.rec = parseRecord(raw);
    this.seen = fp(raw);
    this.storedRefresh = this.rec?.tokens?.refresh_token;
  }

  /** The current record: memory while it is fresh, else the store (which wins when someone else changed it). */
  private async load(force = false): Promise<OAuthRecord | undefined> {
    const now = this.now();
    if (!force && !this.unpersisted && this.rec && now - this.checkedAt < (this.opts.recheckMs ?? RECHECK_MS))
      return this.rec;
    const store = this.requireStore();
    let raw: string | undefined;
    try {
      raw = await store.get(this.service);
    } catch (err) {
      if (this.rec) return this.rec;
      throw new LoginRequiredError(
        this.name,
        this.variant,
        `cannot read ${this.service} from the ${store.label}: ${(err as Error).message}`,
      );
    }
    this.checkedAt = now;
    const f = fp(raw);
    if (this.loggedOut !== undefined) {
      // `turno mcp logout` is removing this item: not logged in until the item changes.
      if (f === this.loggedOut.item && now < this.loggedOut.until) return undefined;
      // The item changed (removed, or a new login), or the logout never removed it: use the store.
      this.loggedOut = undefined;
      this.adopt(raw);
    }
    if (this.unpersisted && this.rec) {
      if (f === this.seen) {
        // Nobody touched the item since our write failed: try again to save the rotated tokens.
        await this.persist(this.rec, { raw });
        return this.rec;
      }
      this.opts.log?.(`${this.label}: a new login or logout replaced the OAuth tokens that were waiting to be saved`);
      this.unpersisted = false;
    }
    if (f !== this.seen) this.adopt(raw);
    return this.rec;
  }

  /** "rotated" when `next` carries a refresh token the store does not have. */
  private kind(next: OAuthRecord): string {
    const r = next.tokens?.refresh_token;
    return r && r !== this.storedRefresh ? "rotated" : "refreshed";
  }

  /** The store refused or could not be read: keep `next` in memory and try again later. */
  private keepPending(next: OAuthRecord, err: unknown): void {
    this.rec = next;
    this.checkedAt = this.now();
    if (!this.unpersisted) {
      this.opts.log?.(
        `${this.label}: could not save the ${this.kind(next)} OAuth tokens to the secret store (${scrub((err as Error).message, [next.tokens?.access_token, next.tokens?.refresh_token])}); keeping them in memory and trying again on the next call`,
      );
    }
    this.unpersisted = true;
  }

  /**
   * Save `next` unless the item changed since mcpd last read or wrote it (`current`: what the
   * caller just read). Returns false when it changed: a login or logout made meanwhile is in the
   * store, it becomes the current record, and `next` is dropped. A failed write keeps `next`
   * pending in memory instead of losing it. With `revokeAt`, tokens dropped because a logout
   * removed the item are revoked in the background (unless that logout said not to); never when
   * a new login replaced it, since some servers revoke the whole grant with one token.
   */
  private async persist(
    next: OAuthRecord,
    current?: { raw: string | undefined },
    revokeAt?: RemoteServer,
  ): Promise<boolean> {
    const store = this.requireStore();
    let now = current;
    if (!now) {
      try {
        now = { raw: await store.get(this.service) };
      } catch (err) {
        this.keepPending(next, err);
        return true;
      }
    }
    if (fp(now.raw) !== this.seen) {
      this.adopt(now.raw);
      this.checkedAt = this.now();
      this.unpersisted = false;
      this.opts.log?.(
        `${this.label}: a ${now.raw === undefined ? "logout" : "new login"} changed the OAuth login while it was being refreshed; keeping that and dropping the refresh`,
      );
      if (now.raw === undefined && revokeAt && this.revokeDropped && next.tokens) {
        void revoke(revokeAt, next, this.opts.resolve, this.opts.fetchFn).then((why) =>
          this.opts.log?.(
            why
              ? `${this.label}: could not revoke the OAuth token the dropped refresh got (${why})`
              : `${this.label}: revoked the OAuth token the dropped refresh got`,
          ),
        );
      }
      return false;
    }
    const kind = this.kind(next);
    const raw = JSON.stringify(next);
    try {
      await store.set(this.service, raw);
    } catch (err) {
      this.keepPending(next, err);
      return true;
    }
    this.rec = next;
    this.checkedAt = this.now();
    this.seen = fp(raw);
    this.storedRefresh = next.tokens?.refresh_token;
    if (this.unpersisted) this.opts.log?.(`${this.label}: saved the ${kind} OAuth tokens that were waiting in memory`);
    this.unpersisted = false;
    return true;
  }

  private usable(t: StoredTokens | undefined): t is StoredTokens {
    return t !== undefined && (t.expires_at === undefined || t.expires_at - EXPIRY_SKEW_MS > this.now());
  }

  private checkBinding(server: RemoteServer, rec: OAuthRecord): void {
    // The login checked where the resource came from (discover); this only asks whether mcp.toml
    // still names that server: its URL, or the origin a root-level resource names.
    const url = resourceUrlFromServerUrl(server.url);
    if (!sameResource(rec.resource, url) && !sameResource(rec.resource, url.origin)) {
      if (isParentPath(rec.resource, url))
        throw new Error(
          `${this.label}: the login is for ${rec.resource}, a parent path of ${server.url} that the server's metadata names; turno no longer accepts that (RFC 9728 section 3.3 asks for the server's own URL), and logging in again will not help until the server's metadata names ${server.url}`,
        );
      throw new LoginRequiredError(
        this.name,
        this.variant,
        `the login is for ${rec.resource}, and mcp.toml now says ${server.url}`,
      );
    }
    const id = server.oauth?.clientId;
    if (rec.registration === "pre-registered" ? id !== rec.client.client_id : id !== undefined) {
      throw new LoginRequiredError(this.name, this.variant, "client_id in mcp.toml changed since the login");
    }
  }

  /** A valid access token for a request, refreshing first when it expired. */
  accessToken(server: RemoteServer): Promise<string> {
    return this.serial(async () => {
      let rec = await this.load();
      // Without usable tokens, look again at once: `turno mcp login` may have just written them.
      if (!rec?.tokens) rec = await this.load(true);
      if (!rec) throw new LoginRequiredError(this.name, this.variant, "not logged in");
      this.checkBinding(server, rec);
      if (!rec.tokens)
        throw new LoginRequiredError(
          this.name,
          this.variant,
          "the authorization server rejected the last refresh token",
        );
      if (this.usable(rec.tokens)) return rec.tokens.access_token;
      return (await this.refresh(server, rec)).access_token;
    });
  }

  /** The server answered 401 to `stale`: refresh unless someone already replaced it. */
  afterUnauthorized(server: RemoteServer, stale: string): Promise<string> {
    return this.serial(async () => {
      const rec = await this.load(true);
      if (!rec?.tokens)
        throw new LoginRequiredError(
          this.name,
          this.variant,
          rec ? "the authorization server rejected the last refresh token" : "not logged in",
        );
      this.checkBinding(server, rec);
      if (rec.tokens.access_token !== stale && this.usable(rec.tokens)) return rec.tokens.access_token;
      return (await this.refresh(server, rec)).access_token;
    });
  }

  /** The tokens of a login that replaced the one being refreshed (persist returned false). */
  private async replaced(server: RemoteServer, retried: boolean): Promise<StoredTokens> {
    const latest = this.rec;
    if (!latest) throw new LoginRequiredError(this.name, this.variant, "not logged in");
    if (!latest.tokens)
      throw new LoginRequiredError(this.name, this.variant, "the authorization server rejected the last refresh token");
    this.checkBinding(server, latest);
    if (this.usable(latest.tokens)) return latest.tokens;
    if (retried) throw new Error(`${this.label}: the login changed twice while it was being refreshed; try again`);
    return this.refresh(server, latest, true);
  }

  private async refresh(server: RemoteServer, rec: OAuthRecord, retried = false): Promise<StoredTokens> {
    const tokens = rec.tokens!;
    const refreshToken = tokens.refresh_token;
    if (!refreshToken)
      throw new LoginRequiredError(
        this.name,
        this.variant,
        "the access token expired and the server gave no refresh token",
      );
    const fetchFn = this.opts.fetchFn ?? fetch;
    let d: Discovery;
    try {
      d = this.discovery ?? (await discover(server, fetchFn));
    } catch (err) {
      throw new Error(`${this.label}: cannot refresh the OAuth token: ${(err as Error).message}`);
    }
    if (!sameIssuer(d.issuer, rec.issuer)) {
      // Spec: credentials are bound to the authorization server that issued them.
      this.discovery = undefined;
      throw new LoginRequiredError(this.name, this.variant, `the server now uses the authorization server ${d.issuer}`);
    }
    this.discovery = d;
    let fresh: OAuthTokens;
    try {
      fresh = await refreshAuthorization(rec.issuer, {
        metadata: d.metadata,
        clientInformation: await clientFor(rec, server.oauth, this.opts.resolve),
        refreshToken,
        resource: rec.resource,
        fetchFn: timed(fetchFn),
      });
    } catch (err) {
      if (
        err instanceof InvalidGrantError ||
        err instanceof InvalidClientError ||
        err instanceof UnauthorizedClientError
      ) {
        // A login or logout in another process may have replaced the token we hold: read the store again.
        const latest = await this.load(true);
        if (!latest) throw new LoginRequiredError(this.name, this.variant, "not logged in");
        const latestRefresh = latest.tokens?.refresh_token;
        if (latestRefresh && latestRefresh !== refreshToken) {
          if (this.usable(latest.tokens)) return latest.tokens!;
          if (!retried) return this.refresh(server, latest, true);
          throw new Error(`${this.label}: the login changed twice while it was being refreshed; try again`);
        }
        // The store still holds the refused token (or none): the login needs to be done again.
        if (latest.tokens) {
          const { tokens: _dropped, ...rest } = latest;
          if (!(await this.persist({ ...rest, savedAt: this.now() }))) return this.replaced(server, true);
        }
        this.opts.log?.(
          `${this.label}: the authorization server rejected the refresh token (${(err as Error).name}); a new login is needed`,
        );
        throw new LoginRequiredError(
          this.name,
          this.variant,
          "the authorization server rejected the refresh token (revoked or expired)",
        );
      }
      // Network trouble or a server error: keep the refresh token for the next try.
      this.discovery = undefined;
      throw new Error(
        `${this.label}: cannot refresh the OAuth token: ${scrub((err as Error).message, [refreshToken, tokens.access_token])}`,
      );
    }
    const next: OAuthRecord = { ...rec, tokens: toStored(fresh, this.now()), savedAt: this.now() };
    // Persist before the new access token is used: with rotation, the old refresh token is spent.
    if (!(await this.persist(next, undefined, server))) return this.replaced(server, retried);
    this.opts.log?.(
      `${this.label}: refreshed the OAuth access token${next.tokens!.refresh_token !== refreshToken ? " (refresh token rotated)" : ""}`,
    );
    return next.tokens!;
  }
}

/** One session per server variant, shared by every instance and profile that uses it. */
export class OAuthSessions {
  private sessions = new Map<string, OAuthSession>();

  constructor(private readonly opts: SessionOptions | ((name: string, variant: string) => SessionOptions)) {}

  get(name: string, variant: string): OAuthSession {
    const key = `${name}@${variant}`;
    let s = this.sessions.get(key);
    if (!s) {
      s = new OAuthSession(name, variant, typeof this.opts === "function" ? this.opts(name, variant) : this.opts);
      this.sessions.set(key, s);
    }
    return s;
  }

  private of(name: string, variants?: string[]): OAuthSession[] {
    // Named variants get a session even before their first use, so what logout marks holds.
    if (variants) return variants.map((v) => this.get(name, v));
    return [...this.sessions.values()].filter((s) => s.name === name);
  }

  /** Forget what memory holds for these variants of a server (every variant when none are named). */
  forget(name: string, variants?: string[]): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.name !== name || (variants && !variants.includes(s.variant))) continue;
      s.forget();
      n++;
    }
    return n;
  }

  /** `turno mcp logout` of these variants (every known one when none are named); see OAuthSession.logout. */
  async logout(
    name: string,
    variants: string[] | undefined,
    revokeWith: RemoteServer | undefined,
  ): Promise<LogoutResult> {
    const all: LogoutResult = { revoked: 0, failed: [] };
    for (const r of await Promise.all(this.of(name, variants).map((s) => s.logout(revokeWith)))) {
      all.revoked += r.revoked;
      all.failed.push(...r.failed);
    }
    return all;
  }

  /** Tokens that exist only in memory right now, without waiting for anything. */
  unsaved(): UnsavedLogin[] {
    return [...this.sessions.values()].flatMap((s) => s.unsaved() ?? []);
  }

  /** Save what is still only in memory; what could not be saved. */
  async flush(): Promise<UnsavedLogin[]> {
    const lost: UnsavedLogin[] = [];
    for (const s of this.sessions.values()) {
      const r = await s.flush().catch(() => s.unsaved());
      if (r) lost.push(r);
    }
    return lost;
  }
}

/** How long mcpd waits for the secret store when it stops. */
const FLUSH_LIMIT_MS = 3000;

/**
 * mcpd is stopping: save tokens still only in memory, waiting at most `limitMs`, and log what is
 * lost and whether a new login is needed for it. Past the limit, what is still unsaved then is
 * logged as lost.
 */
export async function flushBeforeExit(
  logins: { flushLogins(): Promise<UnsavedLogin[]>; unsavedLogins(): UnsavedLogin[] },
  log: (line: string) => void,
  limitMs = FLUSH_LIMIT_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((r) => {
    timer = setTimeout(() => r("late"), limitMs);
    timer.unref();
  });
  const done = await Promise.race([logins.flushLogins().catch(() => logins.unsavedLogins()), late]);
  clearTimeout(timer);
  const lost = done === "late" ? logins.unsavedLogins() : done;
  const within = limitMs % 1000 === 0 ? `${limitMs / 1000} s` : `${limitMs} ms`;
  const why = done === "late" ? ` (the secret store did not answer within ${within})` : "";
  const needed = lost.filter((l) => l.loginNeeded).map((l) => l.label);
  const kept = lost.filter((l) => !l.loginNeeded).map((l) => l.label);
  if (needed.length)
    log(`OAuth tokens not saved${why}, a new login is needed for: ${needed.join(", ")} (turno mcp login <server>)`);
  if (kept.length)
    log(
      `OAuth tokens not saved${why} for: ${kept.join(", ")}; the refresh token in the secret store still works, so no new login is needed`,
    );
}

function withBearer(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * The fetch an OAuth server's transport uses: adds the access token to requests for the
 * server's own origin (never anywhere else), and on a 401 refreshes once and retries.
 */
export function oauthFetch(session: OAuthSession, server: () => RemoteServer, base: FetchLike = fetch): FetchLike {
  return async (url, init) => {
    const def = server();
    if (new URL(String(url)).origin !== new URL(def.url).origin) return base(url, init);
    const token = await session.accessToken(def);
    const res = await base(url, withBearer(init, token));
    if (res.status === 403) {
      const p = extractWWWAuthenticateParams(res);
      if (p.error === "insufficient_scope") {
        await res.body?.cancel().catch(() => {});
        const who = session.variant === "default" ? "" : ` --profile ${session.variant}`;
        throw new Error(
          `${def.name} needs more scopes${p.scope ? ` (${p.scope})` : ""}: run turno mcp login ${def.name}${who}${p.scope ? ` --scope "${p.scope}"` : ""}`,
        );
      }
      return res;
    }
    if (res.status !== 401) return res;
    await res.body?.cancel().catch(() => {});
    const again = await session.afterUnauthorized(def, token);
    const retry = await base(url, withBearer(init, again));
    if (retry.status === 401) {
      await retry.body?.cancel().catch(() => {});
      throw new LoginRequiredError(session.name, session.variant, "the server rejected a freshly refreshed token");
    }
    return retry;
  };
}

/** What `mcp list` and `mcp doctor` show for a variant, read from the store only. */
export type LoginState = "logged in" | "expired" | "login required" | "not logged in" | "unknown";

export async function loginState(
  store: SecretStore | undefined,
  name: string,
  variant: string,
  now = Date.now(),
): Promise<{ state: LoginState; expiresAt?: number; refresh?: boolean }> {
  if (!store) return { state: "unknown" };
  let raw: string | undefined;
  try {
    raw = await store.get(oauthService(name, variant));
  } catch {
    return { state: "unknown" };
  }
  const rec = parseRecord(raw);
  if (!rec) return { state: "not logged in" };
  if (!rec.tokens) return { state: "login required" };
  const t = rec.tokens;
  const expired = t.expires_at !== undefined && t.expires_at <= now;
  if (expired && !t.refresh_token) return { state: "login required" };
  return {
    state: expired ? "expired" : "logged in",
    ...(t.expires_at ? { expiresAt: t.expires_at } : {}),
    refresh: Boolean(t.refresh_token),
  };
}
