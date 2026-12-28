import {
  type Command,
  DRY_RUN,
  type Io,
  type Sub,
  JSON_FLAG,
  bool,
  emit,
  fail,
  group,
  jsonOutput,
  parseFlags,
  str,
} from "turno-core/cli";
import { type RelayAnswer, configureRelay, openConfiguredRelayTurn, readRelay, removeRelay } from "../relay.js";
import type { Ctx } from "./context.js";
import { inAgentSession } from "./vault-export.js";

const STATUS = jsonOutput(["configured", "server", "label", "announce", "reply"]);

function local(io: Io): void {
  if (inAgentSession(io.env)) fail("Run relay setup and testing from your own terminal.");
}

function describe(io: Io, relay: NonNullable<ReturnType<typeof readRelay>>): void {
  io.out(`Relay ${relay.label} at ${relay.server}`);
  io.out(`Announcement topic ${relay.announce}`);
  io.out(`Reply topic ${relay.reply}`);
}

export function relayCommand(c: Ctx): Command {
  const browser = c.names.browser;
  const subs: Record<string, Sub> = {
    ntfy: {
      synopsis: "<server> [--label LABEL] --token keychain:<item> [--dry-run]",
      summary: "configure your ntfy server with a token from the credential store",
      flags: ["--label", "--token", "--dry-run"],
      run: async (args, io) => {
        local(io);
        const p = parseFlags(args, { label: { type: "string" }, token: { type: "string" }, ...DRY_RUN }, 1);
        const [server] = p.positionals;
        const token = str(p, "token");
        if (!server || !token?.startsWith("keychain:"))
          return fail(`Run ${browser} secret set <item>, then ${browser} relay ntfy <server> --token keychain:<item>.`);
        if (bool(p, "dry-run")) {
          io.out("Would configure two relay topics using the stored token.");
          return 0;
        }
        const relay = configureRelay(io.env, server, str(p, "label") ?? "laptop", token.slice("keychain:".length));
        describe(io, relay);
        io.out("The relay server can read the announcements and their reply codes.");
        io.out("Give the relay account publish access to announcements and read access to replies.");
        io.out(
          "Give the phone read access to announcements. Allow anyone to publish to the reply topic and restrict who can read it.",
        );
        io.out(
          "Start the browser server with --relay on or TURNO_BROWSER_RELAY=on after setting the topic permissions.",
        );
        return 0;
      },
    },
    status: {
      synopsis: "[--json]",
      summary: "show the relay address and topics",
      flags: ["--json"],
      json: STATUS,
      run: async (args, io) => {
        const p = parseFlags(args, JSON_FLAG, 0);
        const relay = readRelay(io.env);
        if (bool(p, "json")) {
          const record = relay
            ? {
                configured: true,
                server: relay.server,
                label: relay.label,
                announce: relay.announce,
                reply: relay.reply,
              }
            : { configured: false };
          emit(io, p, STATUS, record);
        } else if (relay) describe(io, relay);
        else io.out("No relay is configured.");
        return 0;
      },
    },
    test: {
      summary: "send one test notice and wait for a reply",
      run: async (args, io) => {
        parseFlags(args, {}, 0);
        local(io);
        if (!readRelay(io.env)) return fail("Configure the relay before testing it.");
        const until = Date.now() + 120_000;
        let answer!: (value: RelayAnswer | undefined) => void;
        const got = new Promise<RelayAnswer | undefined>((resolve) => {
          answer = resolve;
        });
        const timer = setTimeout(() => answer(undefined), until - Date.now());
        const turn = openConfiguredRelayTurn(
          io.env,
          () => until,
          answer,
          () => {},
        );
        try {
          io.out("Choose a reply in the test notice on the phone.");
          const reply = await got;
          if (!reply) return fail(turn.note() ?? "No reply reached the relay.");
          const label = { on_it: "At the machine", skip: "Skip", stop: "Stop" }[reply];
          io.out(`Received ${label}.`);
          return 0;
        } finally {
          clearTimeout(timer);
          turn.close();
        }
      },
    },
    off: {
      synopsis: "[--dry-run]",
      summary: "remove the relay configuration",
      flags: ["--dry-run"],
      run: async (args, io) => {
        const p = parseFlags(args, DRY_RUN, 0);
        if (!bool(p, "dry-run")) removeRelay(io.env);
        io.out(bool(p, "dry-run") ? "Would remove the relay configuration." : "Relay configuration removed.");
        return 0;
      },
    },
  };
  return group("relay", "set up a relay for person-step notifications", subs, { prefix: `${browser} relay` });
}
