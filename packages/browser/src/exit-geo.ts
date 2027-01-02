import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { replaceFileSync } from "turno-core/paths";
import { identityStateDir } from "./ids.js";

/**
 * Where a proxy's traffic leaves, checked against what the identity presents. With a proxy in
 * use (the identity's, the server's or the system's), a site sees the proxy's exit address, and a
 * time zone or locale from another country next to it is a mismatch a site can see. turno asks
 * one service for the exit's country and time zone, through the proxy itself, and warns when the
 * identity's time zone or locale's region differs.
 *
 * The lookup is one HTTPS GET to `GEO_ENDPOINT` (GeoJS: no key, no cookies, no access logs by its
 * privacy policy) with no cookie, no identity name and no header but Host and a generic user
 * agent; only the country, the time zone and the exit point to two decimals (about 1 km, for
 * identity.json `geolocation: "exit"`) are kept, in the identity's state folder, for a day: one
 * answer per identity, for the last proxy, so another proxy asks again. `TURNO_BROWSER_EXIT_CHECK=0`
 * turns it off. A local GeoIP database was not used: the
 * free ones need an account key or weigh tens of megabytes and go stale within a month.
 */

const GEO_ENDPOINT = "https://get.geojs.io/v1/ip/geo.json";

/** How long the lookup for the last proxy is kept. */
const TTL_MS = 24 * 60 * 60 * 1000;

const FILE = "exit-geo.json";
const SALT_FILE = "exit-geo.salt";

/** What the lookup keeps: never the address itself. */
export interface ExitGeo {
  /** The proxy it went through, as `scheme://host:port`. */
  proxy: string;
  /** ISO 3166 two-letter country of the exit address. */
  country: string;
  /** The IANA time zone of the exit address. */
  timezone: string;
  /** The exit point to two decimals (about 1 km), when the reply had one. */
  latitude?: number;
  longitude?: number;
  /** The proxy's user name, which can pick the exit's country on one gateway, as an HMAC keyed by a salt. */
  user?: string;
  /** The distance note the server last gave, as an HMAC keyed by the salt: it gives it once. */
  distanceNoted?: string;
  checkedAt: number;
}

/** A proxy to look up through: Playwright's launch option shape. */
export interface ExitProxy {
  server: string;
  username?: string;
  password?: string;
}

/** True when the person turned the lookup off. */
function exitCheckOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.TURNO_BROWSER_EXIT_CHECK?.trim().toLowerCase();
  return v === "0" || v === "off" || v === "false" || v === "no";
}

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

type Found = Omit<ExitGeo, "proxy" | "checkedAt">;

/** Two decimals of a coordinate the reply gives as a string or a number; NaN otherwise. */
const coordinate = (v: unknown) =>
  (typeof v === "string" && v.trim()) || typeof v === "number" ? Math.round(Number(v) * 100) / 100 : Number.NaN;

/** The country, time zone and exit point in the service's reply, or why it is not one. */
export function parseGeo(body: string): Found | { error: string } {
  let data: { country_code?: unknown; timezone?: unknown; latitude?: unknown; longitude?: unknown };
  try {
    data = JSON.parse(body) as typeof data;
  } catch {
    return { error: "the lookup did not answer JSON" };
  }
  const country = typeof data.country_code === "string" ? data.country_code.toUpperCase() : "";
  const timezone = typeof data.timezone === "string" ? data.timezone : "";
  if (!/^[A-Z]{2}$/.test(country) || !validZone(timezone))
    return { error: "the lookup answered no country or time zone" };
  const [latitude, longitude] = [coordinate(data.latitude), coordinate(data.longitude)];
  return { country, timezone, ...(Number.isFinite(latitude + longitude) ? { latitude, longitude } : {}) };
}

/** The UTC offset of a zone now, in minutes. */
function offsetMinutes(tz: string, at: Date): number | undefined {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(part ?? "");
    if (!m) return undefined;
    return m[1] ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  } catch {
    return undefined;
  }
}

/** The locale most people in `country` use (CLDR likely subtags): `MX` is `es-MX`. */
export function likelyLocale(country: string): string | undefined {
  try {
    const l = new Intl.Locale(`und-${country}`).maximize();
    return l.language && l.language !== "und" ? `${l.language}-${country}` : undefined;
  } catch {
    return undefined;
  }
}

/** The region a locale implies: its own, else the likeliest (`es` is `ES`). */
function regionOf(locale: string): string | undefined {
  try {
    return new Intl.Locale(locale).maximize().region;
  } catch {
    return undefined;
  }
}

/** What the identity presents: its time zone and the locale its pages read. */
export interface Presented {
  timezone: string;
  locale?: string;
  /** The point identity.json sets (not `"exit"`, which is the exit's own). */
  geolocation?: { latitude: number; longitude: number };
}

/** The great-circle distance between two points, in km. */
function distanceKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const r = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * r) / 2) ** 2 +
    Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(((b.longitude - a.longitude) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const BANDS = [
  [5000, "over 5,000 km"],
  [2500, "2,500 to 5,000 km"],
  [1000, "1,000 to 2,500 km"],
  [500, "500 to 1,000 km"],
] as const;

/** The line for a set point over 500 km from the exit's, as a band: never a coordinate. */
function distanceLine(geo: Pick<ExitGeo, "country" | "timezone" | "latitude" | "longitude">, presented: Presented) {
  const point = presented.geolocation;
  if (!point || geo.latitude === undefined || geo.longitude === undefined) return undefined;
  const km = distanceKm(point, { latitude: geo.latitude, longitude: geo.longitude });
  const band = BANDS.find(([min]) => km > min)?.[1];
  return band
    ? `the identity's geolocation is ${band} from where the lookup places the proxy's exit (${geo.country}, ${geo.timezone}): set --geolocation exit, or a point near the exit`
    : undefined;
}

/**
 * The mismatches between the exit address and what the identity presents: a time zone whose
 * offset differs now (zones of the same offset, `Europe/Berlin` and `Europe/Paris`,
 * agree), and a locale whose region is another country. Empty when they agree.
 */
export function geoProblems(
  geo: Pick<ExitGeo, "country" | "timezone" | "latitude" | "longitude">,
  presented: Presented,
  at = new Date(),
): string[] {
  return geoFindings(geo, presented, at).map((f) => f.text);
}

/** `geoProblems`' lines, each with the `set` option that answers it (none for a locale nothing matches). */
function geoFindings(
  geo: Pick<ExitGeo, "country" | "timezone" | "latitude" | "longitude">,
  presented: Presented,
  at = new Date(),
): { text: string; set?: string }[] {
  const out: { text: string; set?: string }[] = [];
  const exit = offsetMinutes(geo.timezone, at);
  const mine = offsetMinutes(presented.timezone, at);
  if (exit !== undefined && mine !== undefined && exit !== mine)
    out.push({
      text: `the proxy exits in ${geo.country} (${geo.timezone}), but the identity's time zone is ${presented.timezone}: set --timezone ${geo.timezone}`,
      set: `--timezone ${geo.timezone}`,
    });
  const region = presented.locale ? regionOf(presented.locale) : undefined;
  if (presented.locale && region && region !== geo.country) {
    const likely = likelyLocale(geo.country);
    out.push({
      text: `the proxy exits in ${geo.country}, but the identity's locale is ${presented.locale}${likely ? `: ${likely} would match it` : ""}`,
      ...(likely ? { set: `--locale ${likely}` } : {}),
    });
  }
  const far = distanceLine(geo, presented);
  if (far) out.push({ text: far, set: "--geolocation exit" });
  return out;
}

/** The proxy as the cache keys it, without credentials. */
function proxyKey(server: string): string {
  try {
    const u = new URL(server);
    return `${u.protocol}//${u.host}`;
  } catch {
    return server;
  }
}

/** The last lookup for this identity, when it went through `proxy` and is less than a day old. */
function readExitGeo(id: string, env: NodeJS.ProcessEnv, proxy?: string, now = Date.now(), ttl = TTL_MS) {
  const file = join(identityStateDir(id, env), FILE);
  if (!existsSync(file)) return undefined;
  try {
    const geo = JSON.parse(readFileSync(file, "utf8")) as ExitGeo;
    if (proxy !== undefined && geo.proxy !== proxyKey(proxy)) return undefined;
    // A hand-edited or damaged entry is no lookup: the caller asks again.
    const within = (v: unknown, max: number) => typeof v === "number" && Math.abs(v) <= max;
    const point = geo.latitude === undefined && geo.longitude === undefined;
    if (!(point || (within(geo.latitude, 90) && within(geo.longitude, 180))) || !Number.isFinite(geo.checkedAt))
      return undefined;
    if (typeof geo.country !== "string" || !/^[A-Z]{2}$/.test(geo.country) || !validZone(geo.timezone))
      return undefined;
    if (now - geo.checkedAt > ttl || geo.checkedAt > now) return undefined;
    return geo;
  } catch {
    return undefined;
  }
}

/** The salt, when `file` is a regular 0600 file (any on Windows) of exactly 32 bytes, not through a link; null when there is none. */
function readSalt(file: string): Buffer | undefined | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    const loose = process.platform !== "win32" && (st.mode & 0o077) !== 0;
    if (!st.isFile() || loose || st.size !== 32) return undefined;
    const salt = Buffer.alloc(32);
    return readSync(fd, salt, 0, 32, 0) === 32 ? salt : undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const isFolder = (file: string) => lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true;
const TEMP = /^\.exit-geo\.salt\.[0-9a-f]{16}$/;
let saidNoLinks = false;

/** Unlinks the salt's temp files a process left over a minute ago; nothing but regular files. */
function dropStaleTemps(dir: string) {
  for (const name of readdirSync(dir).filter((n) => TEMP.test(n))) {
    const st = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (st?.isFile() && Date.now() - st.mtimeMs > 60_000) unlinkSync(join(dir, name));
  }
}

/**
 * A new salt in place of a missing or bad one (unlinked, never removed recursively), or the one
 * another process made first. A folder there is never touched: then there is none.
 */
function replaceSalt(dir: string, file: string): Buffer | undefined {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (st?.isDirectory()) return undefined;
    if (st && !readSalt(file)) {
      // Only the bad file checked, and only while it still reads bad: a salt another process
      // linked in since stays, though it may reuse the inode (ext4 does at once) and, on a
      // coarse clock or without inode numbers (0 on some Windows file systems), its ctime.
      const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      const same = now?.ino === st.ino && now.dev === st.dev && now.ctimeNs === st.ctimeNs;
      // Gone (ENOENT) is not bad: whatever is there by the unlink is another process's salt.
      if (same && readSalt(file) === undefined) {
        try {
          unlinkSync(file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
    }
    if (isFolder(file)) return undefined;
    // Written whole to a file of its own, then linked into place: no process reads half of one,
    // and the first link wins.
    const tmp = join(dir, `.${SALT_FILE}.${randomBytes(8).toString("hex")}`);
    writeFileSync(tmp, randomBytes(32), { mode: 0o600, flag: "wx", flush: true });
    try {
      linkSync(tmp, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "ENOTSUP", "EXDEV"].includes(code) && !saidNoLinks) {
        saidNoLinks = true;
        process.stderr.write(
          `turno-browser: ${dir} takes no hard links (${code}): no salt key, so no exit point is kept\n`,
        );
      }
      throw err;
    } finally {
      unlinkSync(tmp);
    }
    dropStaleTemps(dir);
  } catch {
    // Another process linked its salt first, or none can be made: read what is there.
  }
  return readSalt(file) ?? undefined;
}

/**
 * The proxy user's key for the cache (undefined without a user name): an HMAC keyed by 32 random
 * bytes in a 0600 file next to the cache. With no salt there is no key (null): nothing is kept.
 */
export function userKey(id: string, env: NodeJS.ProcessEnv, proxy: ExitProxy): string | null | undefined {
  if (!proxy.username) return undefined;
  const salt = identitySalt(id, env);
  return salt ? createHmac("sha256", salt).update(proxy.username).digest("hex").slice(0, 16) : null;
}

function identitySalt(id: string, env: NodeJS.ProcessEnv): Buffer | undefined {
  const dir = identityStateDir(id, env);
  const file = join(dir, SALT_FILE);
  return readSalt(file) ?? replaceSalt(dir, file);
}

function writeExitGeo(id: string, env: NodeJS.ProcessEnv, geo: ExitGeo): void {
  const dir = identityStateDir(id, env);
  const file = join(dir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  // A failed write must not discard the point or the warnings for this launch.
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(geo, null, 2)}\n`, { mode: 0o600 });
    replaceFileSync(tmp, file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

/** Reads from a socket until `done` says the bytes so far are enough. */
function readUntil(socket: Socket, done: (data: Buffer) => number | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      const n = done(data);
      if (n === undefined) return;
      cleanup();
      if (n < data.length) socket.unshift(data.subarray(n));
      resolve(data.subarray(0, n));
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("the proxy closed the connection"));
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("error", onError);
  });
}

/** A raw TCP connection to `host:port` through the proxy (HTTP CONNECT, SOCKS4a or SOCKS5). */
async function tunnel(proxy: ExitProxy, host: string, port: number): Promise<Socket> {
  const url = new URL(proxy.server);
  const scheme = url.protocol.replace(/:$/, "");
  const defaultPort = scheme === "https" ? 443 : scheme === "http" ? 80 : 1080;
  const proxyPort = Number(url.port || defaultPort);
  const socket: Socket =
    scheme === "https"
      ? tlsConnect({ host: url.hostname, port: proxyPort, servername: url.hostname })
      : netConnect({ host: url.hostname, port: proxyPort });
  await new Promise<void>((resolve, reject) => {
    socket.once(scheme === "https" ? "secureConnect" : "connect", () => resolve());
    socket.once("error", reject);
  });
  if (scheme === "http" || scheme === "https") {
    const auth =
      proxy.username !== undefined && proxy.password !== undefined
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n`
        : "";
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    const head = await readUntil(socket, (d) => {
      const i = d.indexOf("\r\n\r\n");
      return i < 0 ? undefined : i + 4;
    });
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString("latin1"))?.[1];
    if (status !== "200") throw new Error(`the proxy answered ${status ?? "something else"} to CONNECT`);
    return socket;
  }
  if (scheme === "socks5") {
    socket.write(Buffer.from([5, 1, 0]));
    const hello = await readUntil(socket, (d) => (d.length >= 2 ? 2 : undefined));
    if (hello[0] !== 5 || hello[1] !== 0) throw new Error("the SOCKS5 proxy wants a sign-in");
    const name = Buffer.from(host);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    const reply = await readUntil(socket, (d) => {
      if (d.length < 5) return undefined;
      const len = d[3] === 1 ? 4 : d[3] === 4 ? 16 : d[3] === 3 ? 1 + d[4]! : 0;
      return d.length >= 4 + len + 2 ? 4 + len + 2 : undefined;
    });
    if (reply[1] !== 0) throw new Error(`the SOCKS5 proxy refused the connection (${reply[1]})`);
    return socket;
  }
  if (scheme === "socks4") {
    socket.write(
      Buffer.concat([Buffer.from([4, 1, port >> 8, port & 255, 0, 0, 0, 1, 0]), Buffer.from(host), Buffer.from([0])]),
    );
    const reply = await readUntil(socket, (d) => (d.length >= 8 ? 8 : undefined));
    if (reply[1] !== 0x5a) throw new Error("the SOCKS4 proxy refused the connection");
    return socket;
  }
  socket.destroy();
  throw new Error(`a ${scheme} proxy cannot be checked`);
}

/**
 * The exit's country, time zone and point, asked of `GEO_ENDPOINT` through the proxy. The request
 * carries nothing but the endpoint's host and a generic user agent.
 */
export async function lookupExit(proxy: ExitProxy, timeoutMs = 5000, endpoint = GEO_ENDPOINT): Promise<Found> {
  const target = new URL(endpoint);
  let raw: Socket | undefined;
  const work = (async () => {
    raw = await tunnel(proxy, target.hostname, Number(target.port || 443));
    const tls = tlsConnect({ socket: raw, servername: target.hostname });
    await new Promise<void>((resolve, reject) => {
      tls.once("secureConnect", () => resolve());
      tls.once("error", reject);
    });
    // HTTP/1.0: one plain body, closed at the end, never chunked.
    tls.write(
      `GET ${target.pathname}${target.search} HTTP/1.0\r\nHost: ${target.host}\r\nUser-Agent: turno-browser\r\nAccept: application/json\r\n\r\n`,
    );
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      tls.on("data", (c: Buffer) => chunks.push(c));
      tls.once("end", () => resolve());
      tls.once("close", () => resolve());
      tls.once("error", reject);
    });
    tls.destroy();
    const text = Buffer.concat(chunks).toString("utf8");
    const split = text.indexOf("\r\n\r\n");
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1];
    if (status !== "200" || split < 0) throw new Error(`the lookup answered ${status ?? "nothing"}`);
    const geo = parseGeo(text.slice(split + 4));
    if ("error" in geo) throw new Error(geo.error);
    return geo;
  })();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the lookup took too long")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    (raw as Socket | undefined)?.destroy();
  }
}

/**
 * Looks the exit up (once a day for the last proxy) and returns the mismatches; nothing when the check is
 * off or the lookup fails (a failed lookup is not a mismatch). For the launch: it never throws.
 */
export async function checkExit(
  identity: { id: string; env: NodeJS.ProcessEnv },
  proxy: ExitProxy,
  presented: Presented,
  lookup: typeof lookupExit = lookupExit,
): Promise<string[]> {
  if (exitCheckOff(identity.env)) return [];
  try {
    const user = userKey(identity.id, identity.env, proxy);
    let geo = readExitGeo(identity.id, identity.env, proxy.server);
    if (!geo || geo.user !== user) {
      const found = await lookup(proxy);
      const noted = readExitGeo(identity.id, identity.env, proxy.server, Date.now(), Infinity)?.distanceNoted;
      geo = { proxy: proxyKey(proxy.server), ...found, ...(user ? { user } : {}), checkedAt: Date.now() };
      if (noted) geo.distanceNoted = noted;
      // Without a key the entry is not kept: a request with no user would take it as its own.
      if (user !== null) writeExitGeo(identity.id, identity.env, geo);
    }
    const problems = geoProblems(geo, presented);
    // The distance once per set point, band and exit point; every time without a salt to key it.
    const far = distanceLine(geo, presented);
    const salt = far && user !== null ? identitySalt(identity.id, identity.env) : undefined;
    if (!far || !salt) return problems;
    const { latitude, longitude } = presented.geolocation!;
    const seen = `${far}|${latitude.toFixed(2)},${longitude.toFixed(2)}|${geo.latitude},${geo.longitude}`;
    const key = createHmac("sha256", salt).update(seen).digest("hex").slice(0, 8);
    if (geo.distanceNoted === key) return problems.filter((p) => p !== far);
    // Not kept (a read-only folder, a full disk): the note only comes again at the next start.
    writeExitGeo(identity.id, identity.env, { ...geo, distanceNoted: key });
    return problems;
  } catch {
    return [];
  }
}

/**
 * For `show`, `status` and `doctor`, without going online: the last lookup through `proxyServer`
 * and what in it does not match. Undefined when there is no recent lookup for that proxy.
 */
export function exitReport(
  id: string,
  env: NodeJS.ProcessEnv,
  proxyServer: string,
  presented: Presented,
): { geo: ExitGeo; problems: string[]; findings: { text: string; set?: string }[] } | undefined {
  const geo = readExitGeo(id, env, proxyServer);
  const findings = geo ? geoFindings(geo, presented) : [];
  return geo ? { geo, problems: findings.map((f) => f.text), findings } : undefined;
}

/** The exit point for `geolocation: "exit"` (the kept lookup's, else a new one), or why there is none. */
export async function exitPoint(
  identity: { id: string; env: NodeJS.ProcessEnv },
  proxy: ExitProxy,
  lookup: typeof lookupExit = lookupExit,
): Promise<{ latitude: number; longitude: number } | { error: string }> {
  if (exitCheckOff(identity.env)) return { error: "the exit lookup is off (TURNO_BROWSER_EXIT_CHECK)" };
  const user = userKey(identity.id, identity.env, proxy);
  let geo = readExitGeo(identity.id, identity.env, proxy.server);
  if (geo?.latitude === undefined || geo.user !== user) {
    try {
      geo = {
        proxy: proxyKey(proxy.server),
        ...(await lookup(proxy)),
        ...(user ? { user } : {}),
        checkedAt: Date.now(),
      };
    } catch (error) {
      const file = join(identityStateDir(identity.id, identity.env), FILE);
      return {
        error: `the exit lookup failed (${(error as Error).message}), and ${file} holds no point for this proxy`,
      };
    }
    if (user !== null) writeExitGeo(identity.id, identity.env, geo);
  }
  const { latitude, longitude } = geo;
  return longitude === undefined
    ? { error: "the exit lookup answered no coordinates" }
    : { latitude: latitude!, longitude };
}
