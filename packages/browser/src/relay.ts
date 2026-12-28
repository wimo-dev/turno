import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { browserPaths, replaceFileSync, writePrivateFile } from "turno-core/paths";
import { requireSecretStore } from "turno-core/secrets";

export type RelayAnswer = "on_it" | "skip" | "stop";

export interface RelayConfig {
  server: string;
  label: string;
  announce: string;
  reply: string;
  item: string;
}

export interface RelayTurn {
  close(): void;
  note(): string | undefined;
}

type TurnOptions = {
  config: RelayConfig;
  token(): Promise<string | undefined>;
  deadline(): number;
  onAnswer(answer: RelayAnswer): void;
};

const ANSWERS = [
  ["on_it", "At the machine"],
  ["skip", "Skip"],
  ["stop", "Stop"],
] as const;
const NETWORK_MS = 10_000;
const MAX_REPLIES = 200;
const MAX_REPLY_BYTES = 256;
const MAX_LINE_BYTES = 4096;
const TOPIC = /^[A-Za-z0-9_-]{1,64}$/;

export function relaySetting(flag: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return (flag ?? env.TURNO_BROWSER_RELAY ?? "").trim().toLowerCase() === "on";
}

function pathOf(env: NodeJS.ProcessEnv): string {
  return join(browserPaths(env).browserDir, "relay.json");
}

function checked(config: RelayConfig): RelayConfig {
  let url: URL;
  try {
    url = new URL(config.server);
  } catch {
    throw new Error("Enter an HTTPS relay address.");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Use an HTTPS relay address without credentials, a query or a fragment.");
  if (!/^[A-Za-z][A-Za-z0-9 -]{0,23}$/.test(config.label))
    throw new Error("Use a short relay label made of letters, digits, spaces or hyphens.");
  if (!TOPIC.test(config.announce) || !TOPIC.test(config.reply) || config.announce === config.reply)
    throw new Error("The relay needs two distinct topic names.");
  if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(config.item))
    throw new Error("Set the relay token using a keychain item reference.");
  return { ...config, server: url.href.replace(/\/+$/, "") };
}

export function configureRelay(env: NodeJS.ProcessEnv, server: string, label: string, item: string): RelayConfig {
  const config = checked({
    server,
    label,
    item,
    announce: `tn${randomBytes(16).toString("hex")}`,
    reply: `tn${randomBytes(16).toString("hex")}`,
  });
  const file = pathOf(env);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writePrivateFile(temporary, `${JSON.stringify({ ...config, item: `keychain:${config.item}` })}\n`, env);
    replaceFileSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  return config;
}

export function readRelay(env: NodeJS.ProcessEnv): RelayConfig | undefined {
  let raw: string;
  try {
    raw = readFileSync(pathOf(env), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Could not read the relay configuration.");
  }
  try {
    const { server, label, announce, reply, item } = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof server === "string" &&
      typeof label === "string" &&
      typeof announce === "string" &&
      typeof reply === "string" &&
      typeof item === "string" &&
      item.startsWith("keychain:")
    )
      return checked({ server, label, announce, reply, item: item.slice("keychain:".length) });
  } catch {
    /* The public error only identifies the configuration. */
  }
  throw new Error("The relay configuration is invalid. Run relay ntfy again.");
}

export function removeRelay(env: NodeJS.ProcessEnv): void {
  rmSync(pathOf(env), { force: true });
}

export function openConfiguredRelayTurn(
  env: NodeJS.ProcessEnv,
  deadline: TurnOptions["deadline"],
  onAnswer: TurnOptions["onAnswer"],
  redact: (token: string) => void,
): RelayTurn {
  let config: RelayConfig | undefined;
  try {
    config = readRelay(env);
  } catch {
    return { close() {}, note: () => "The relay configuration could not be read." };
  }
  if (!config) return { close() {}, note: () => "There is no relay configured." };
  const relay = config;
  return openRelayTurn({
    config: relay,
    deadline,
    token: async () => {
      const key = await requireSecretStore(env).get(relay.item);
      if (key) redact(key);
      return key;
    },
    onAnswer: (answer) => {
      if (readRelay(env)?.announce === relay.announce) onAnswer(answer);
    },
  });
}

function equalToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    /* Drop malformed messages. */
  }
  return undefined;
}

async function readReplies(body: ReadableStream<Uint8Array>, receive: (line: string) => boolean): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let lineEnd = buffer.indexOf("\n");
      while (lineEnd >= 0) {
        if (lineEnd > MAX_LINE_BYTES || !receive(buffer.slice(0, lineEnd))) return;
        buffer = buffer.slice(lineEnd + 1);
        lineEnd = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_LINE_BYTES) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Publishes one turn and consumes its replies only while the local step is open. */
export function openRelayTurn(options: TurnOptions): RelayTurn {
  const { config } = options;
  const ref = randomBytes(2).toString("hex").toUpperCase();
  const tokens = new Map(ANSWERS.map(([answer]) => [answer, randomBytes(16).toString("base64url")]));
  const start = Math.floor(Date.now() / 1000);
  const listening = new AbortController();
  let closed = false;
  let delivered = false;
  let report: string | undefined = "Relay delivery was still pending.";
  let count = 0;

  const send = async (authorization: string, payload: object) => {
    const response = await fetch(config.server, {
      method: "POST",
      redirect: "error",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ topic: config.announce, ...payload }),
      signal: AbortSignal.timeout(NETWORK_MS),
    });
    await response.body?.cancel();
    return response.status;
  };

  const run = async () => {
    const key = await options.token();
    if (closed) return;
    if (!key || !/^[!-~]+$/.test(key)) {
      report = "The relay token could not be read.";
      return;
    }
    const authorization = `Bearer ${key}`;
    const minutes = Math.max(1, Math.ceil((options.deadline() - Date.now()) / 60_000));
    const status = await send(authorization, {
      title: "Browser step",
      message: `${config.label} needs your input. About ${minutes} min left. Ref ${ref}.`,
      priority: 4,
      actions: ANSWERS.map(([answer, label]) => ({
        action: "http",
        label,
        method: "POST",
        url: `${config.server}/${config.reply}`,
        body: JSON.stringify({ ref, answer, token: tokens.get(answer) }),
        clear: answer !== "on_it",
      })),
    });
    if (status < 200 || status >= 300) {
      report = `The relay declined the announcement (HTTP ${status}).`;
      return;
    }
    report = undefined;
    delivered = true;
    try {
      if (closed) return;
      const timer = setTimeout(() => listening.abort(new Error("reply stream did not open")), NETWORK_MS);
      const response = await fetch(`${config.server}/${config.reply}/json?since=${start}`, {
        headers: { authorization },
        redirect: "error",
        signal: listening.signal,
      }).finally(() => clearTimeout(timer));
      if (!response.ok || !response.body) {
        report = `The relay did not open its reply stream (HTTP ${response.status}).`;
        await response.body?.cancel();
        return;
      }
      await readReplies(response.body, (line) => {
        if (closed || Date.now() >= options.deadline()) return false;
        const event = json(line);
        if (event?.event === "open" || event?.event === "keepalive") return true;
        if (++count > MAX_REPLIES) {
          report = "The relay reply limit was reached.";
          return false;
        }
        if (
          event?.event !== "message" ||
          typeof event.message !== "string" ||
          Buffer.byteLength(event.message) > MAX_REPLY_BYTES
        )
          return true;
        const reply = json(event.message);
        if (reply?.ref !== ref || typeof reply.token !== "string") return true;
        const answer = ANSWERS.find(([value]) => value === reply.answer)?.[0];
        const token = answer && tokens.get(answer);
        if (!answer || !token || !equalToken(token, reply.token)) return true;
        tokens.delete(answer);
        if (answer !== "on_it") tokens.clear();
        options.onAnswer(answer);
        return answer === "on_it";
      });
      if (!closed && tokens.size && report === undefined && Date.now() < options.deadline())
        report = "The relay reply stream closed before the step ended.";
    } catch {
      if (!closed) report = "The relay reply stream could not be read.";
    } finally {
      // A terminal answer can finish reading before the browser finishes cleaning up the step.
      await finished;
      await send(authorization, { message: `Turn ${ref} ended.`, priority: 1 }).catch(() => {});
    }
  };

  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  void run().catch(() => {
    report = delivered ? "The relay reply stream could not be read." : "The relay announcement could not be delivered.";
  });
  return {
    close() {
      closed = true;
      tokens.clear();
      listening.abort();
      finish();
    },
    note: () => report,
  };
}
