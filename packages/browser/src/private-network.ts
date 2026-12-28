import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { BlockList, type Socket, createConnection, createServer, isIP } from "node:net";
import type { McpConfig } from "./upstream.js";

const local = new BlockList();
local.addSubnet("127.0.0.0", 8);
local.addAddress("::1", "ipv6");

const restricted = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  restricted.addSubnet(address, prefix);
// Restrict IPv6 to global unicast, excluding transition addresses with embedded IPv4.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
restricted.addSubnet("2001::", 32, "ipv6");
restricted.addSubnet("2002::", 16, "ipv6");

function loopback(address: string): boolean {
  return local.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

function publicAddress({ address, family }: LookupAddress): boolean {
  if (isIP(address) !== family) return false;
  return family === 4
    ? !restricted.check(address)
    : globalV6.check(address, "ipv6") && !restricted.check(address, "ipv6");
}

type Resolve = (host: string) => Promise<LookupAddress[]>;

/** Evaluate the resolver's whole answer before giving any of it to the socket. */
export async function resolvePrivateDestination(
  host: string,
  allowLocal: boolean,
  resolve: Resolve = (name) => lookup(name, { all: true }),
): Promise<{ answers: LookupAddress[] } | { blocked: true }> {
  const family = isIP(host);
  const answers = family ? [{ address: host, family }] : await resolve(host);
  if (!answers.length) throw new Error("No addresses");
  if (answers.every(publicAddress) || (allowLocal && answers.every(({ address }) => loopback(address))))
    return { answers };
  return { blocked: true };
}

function normalizedHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

const HOST_NAME = /^[a-z0-9_][a-z0-9_.-]*$/;

/** Chrome sends literals in the SOCKS name field as well as in address fields. */
export function socksHost(word: string): string {
  const host = normalizedHost(word);
  if (isIP(host) === 6) return normalizedHost(new URL(`http://[${host}]`).hostname);
  if (HOST_NAME.test(host)) return host;
  throw new Error("Invalid SOCKS hostname");
}

function targetKey(host: string, port: number): string {
  return JSON.stringify([normalizedHost(host), port]);
}

export function localTarget(value: string): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:/@?#\s]+):(\d+)$/.exec(value);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) throw new Error("--allow-local expects host:port or [IPv6]:port");
  try {
    const host = normalizedHost(new URL(`http://${match[1]}`).hostname);
    if (host && (isIP(host) || HOST_NAME.test(host))) return { host, port };
  } catch {
    /* report the expected form */
  }
  throw new Error("--allow-local expects host:port or [IPv6]:port");
}

export interface PrivateNetworkOptions {
  allowLocal: Array<{ host: string; port: number }>;
}

export interface PrivateNetwork {
  server: string;
  allowHostPort(port: number, address: "127.0.0.1" | "::1"): () => void;
  close(): void;
}

const SUCCESS = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
const REFUSED = Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]);
const FAILED = Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0]);

async function readBytes(client: Socket, length: number, signal: AbortSignal): Promise<Buffer> {
  while (!client.destroyed && !client.readableEnded) {
    const chunk = client.read(length) as Buffer | null;
    if (chunk?.length === length) return chunk;
    if (chunk) break;
    await once(client, "readable", { signal });
  }
  throw new Error("Incomplete SOCKS request");
}

async function readTarget(read: (length: number) => Promise<Buffer>): Promise<{ host: string; port: number }> {
  const [version, method, reserved, type] = await read(4);
  if (version !== 5 || method !== 1 || reserved !== 0) throw new Error("Expected SOCKS connect");
  let host: string;
  if (type === 1) host = [...(await read(4))].join(".");
  else if (type === 4) {
    const address = await read(16);
    host = Array.from({ length: 8 }, (_, i) => address.readUInt16BE(i * 2).toString(16)).join(":");
    host = socksHost(host);
  } else if (type === 3) {
    const length = (await read(1))[0]!;
    if (!length) throw new Error("Invalid SOCKS hostname");
    host = socksHost((await read(length)).toString("latin1"));
  } else throw new Error("Invalid SOCKS address type");
  const port = (await read(2)).readUInt16BE();
  if (!port) throw new Error("Invalid SOCKS port");
  return { host, port };
}

/** Sends Chrome's web connections through a resolver and uses only the checked answers. */
export async function startPrivateNetwork(
  options: PrivateNetworkOptions,
  ownsLivePort: (port: number) => boolean,
): Promise<PrivateNetwork> {
  const exceptions = new Set(options.allowLocal.map(({ host, port }) => targetKey(host, port)));
  const ownEndpoints = new Map<number, "127.0.0.1" | "::1">();
  const connections = new Set<Socket>();
  let warned = false;
  const handle = async (client: Socket) => {
    const abort = new AbortController();
    client.once("close", () => abort.abort());
    client.setTimeout(10_000, () => client.destroy());
    const read = (length: number) => readBytes(client, length, abort.signal);
    const [version, count] = await read(2);
    if (version !== 5 || !count || !(await read(count)).includes(0)) {
      client.end(Buffer.from([5, 255]));
      return;
    }
    client.write(Buffer.from([5, 0]));
    const { host, port } = await readTarget(read);
    const own = ownsLivePort(port) ? "127.0.0.1" : ownEndpoints.get(port);
    const ownAddress = own && (host === "localhost" || host === own) ? own : undefined;
    const result = await resolvePrivateDestination(
      ownAddress ?? host,
      Boolean(ownAddress) || exceptions.has(targetKey(host, port)),
    );
    if (client.destroyed) return;
    if ("blocked" in result) {
      if (!warned) {
        warned = true;
        process.stderr.write(
          "turno-browser-mcp: --block-private refused a connection to a local or restricted address.\n",
        );
      }
      client.end(REFUSED);
      return;
    }
    const { answers } = result;
    const remote = createConnection({
      host: ownAddress ?? host,
      port,
      autoSelectFamily: true,
      // Node chooses between the checked addresses without asking the resolver again.
      lookup: (_host, { all }, cb) => (all ? cb(null, answers) : cb(null, answers[0]!.address, answers[0]!.family)),
    });
    remote.unref();
    client.once("close", () => remote.destroy());
    remote.once("close", () => client.end());
    remote.on("error", () => remote.destroy());
    await once(remote, "connect", { signal: abort.signal });
    client.setTimeout(0);
    client.write(SUCCESS);
    client.pipe(remote).pipe(client);
  };
  const server = createServer((client) => {
    connections.add(client);
    client.unref();
    client.on("error", () => client.destroy());
    client.once("close", () => connections.delete(client));
    void handle(client).catch(() => {
      if (!client.destroyed) client.end(FAILED);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The private network proxy has no loopback port");
  return {
    server: `socks5://127.0.0.1:${address.port}`,
    allowHostPort(port, address) {
      ownEndpoints.set(port, address);
      return () => ownEndpoints.delete(port);
    },
    close() {
      server.close();
      for (const connection of connections) connection.destroy();
    },
  };
}

export function withPrivateNetwork(config: McpConfig, network: PrivateNetwork): McpConfig {
  const { browser } = config;
  const launch = browser.launchOptions;
  const args = (launch.args as string[] | undefined) ?? [];
  if (
    browser.browserName !== "chromium" ||
    browser.cdpEndpoint ||
    browser.remoteEndpoint ||
    config.extension ||
    process.env.SELENIUM_REMOTE_URL
  )
    throw new Error("--block-private needs a Chrome instance launched by this server");
  const proxySwitch = (arg: string) => /^--(?:proxy-|no-proxy-server|no-proxy-bypass-list)/.test(arg);
  const requiredSwitch = (arg: string) =>
    proxySwitch(arg) || /^--(?:disable-quic|force-webrtc-ip-handling-policy)(?:=|$)/.test(arg);
  if (
    launch.proxy !== undefined ||
    browser.contextOptions?.proxy !== undefined ||
    args.some(proxySwitch) ||
    launch.clientCertificates !== undefined ||
    browser.contextOptions?.clientCertificates !== undefined
  )
    throw new Error("--block-private cannot be combined with another proxy or client certificates");
  const ignore = launch.ignoreDefaultArgs;
  if (ignore === true || (Array.isArray(ignore) && ignore.some(requiredSwitch)))
    throw new Error("--block-private needs Chrome's proxy and transport arguments");
  return {
    ...config,
    browser: {
      ...browser,
      launchOptions: {
        ...launch,
        proxy: { server: network.server, bypass: "<-loopback>" },
        args: [
          ...args.filter(
            (arg) => !/^--(?:enable-quic|origin-to-force-quic-on|force-webrtc-ip-handling-policy)(?:=|$)/.test(arg),
          ),
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      },
    },
  };
}
