import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { configureRelay, openRelayTurn, readRelay, type RelayAnswer, relaySetting, removeRelay } from "../src/relay.js";
import { buildArgv } from "../src/argv.js";
import { fakeRelay } from "./helpers/relay.js";
import { sandbox } from "./helpers/sandbox.js";

it("stores only a credential reference and enables the relay explicitly", () => {
  const sb = sandbox();
  try {
    expect(relaySetting(undefined, sb.env)).toBe(false);
    expect(
      relaySetting(buildArgv(["--identity", "work", "--relay", "off"], { env: sb.env }).relay, {
        TURNO_BROWSER_RELAY: "on",
      }),
    ).toBe(false);
    expect(relaySetting(undefined, { TURNO_BROWSER_RELAY: "on" })).toBe(true);
    expect(buildArgv(["--identity", "work", "--relay=on"], { env: sb.env }).relay).toBe("on");
    const configured = configureRelay(sb.env, "https://relay.example.test", "laptop", "fixture-key");
    expect(configured.announce).not.toBe(configured.reply);
    const path = join(sb.home, ".local", "share", "turno", "browser", "relay.json");
    expect(readFileSync(path, "utf8")).toContain('"keychain:fixture-key"');
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readRelay(sb.env)).toEqual(configured);
    expect(() => configureRelay(sb.env, "https://user:pass@relay.example.test", "laptop", "fixture-key")).toThrow(
      "Use an HTTPS relay address without credentials",
    );
    removeRelay(sb.env);
    expect(readRelay(sb.env)).toBeUndefined();
  } finally {
    sb.cleanup();
  }
});

it("publishes a minimal turn and accepts only the matching one-use answers", async () => {
  const relay = await fakeRelay();
  const seen: RelayAnswer[] = [];
  let until = Date.now() + 60_000;
  const turn = openRelayTurn({
    config: { server: relay.server, label: "laptop", announce: "notice", reply: "reply", item: "fixture" },
    token: async () => "fixture-access-token",
    deadline: () => until,
    onAnswer: (answer) => seen.push(answer),
  });
  try {
    await vi.waitFor(() => expect(relay.publishes).toHaveLength(1));
    const [notice] = relay.publishes;
    expect(Object.keys(notice!).sort()).toEqual(["actions", "message", "priority", "title", "topic"]);
    expect(notice!.message).toMatch(/^laptop needs your input\. About \d+ min left\. Ref [0-9A-F]{4}\.$/);
    const actions = notice!.actions!;
    expect(actions.map((a: { label: string }) => a.label)).toEqual(["At the machine", "Skip", "Stop"]);
    for (const action of actions) {
      expect(action).toMatchObject({ action: "http", method: "POST", url: relay.server + "/reply" });
      expect(action.headers).toBeUndefined();
    }
    expect(JSON.stringify(notice)).not.toContain("fixture-access-token");
    const onIt = JSON.parse(actions[0]!.body);
    await relay.answer(JSON.stringify({ ...onIt, answer: "stop" }));
    await relay.answer(JSON.stringify({ ...onIt, answer: "done" }));
    await relay.answer(JSON.stringify({ ...onIt, ref: "WRONG" }));
    await relay.answer(actions[0]!.body);
    await relay.answer(actions[0]!.body);
    await vi.waitFor(() => expect(seen).toEqual(["on_it"]));
    until = Date.now() + 60_000;
    await relay.answer(actions[1]!.body);
    await relay.answer(actions[2]!.body);
    await vi.waitFor(() => expect(seen).toEqual(["on_it", "skip"]));
    turn.close();
    await vi.waitFor(() => expect(relay.publishes).toHaveLength(2));
    expect(relay.publishes[1]?.actions).toBeUndefined();
    expect(relay.authorizations.every((h) => h === "Bearer fixture-access-token")).toBe(true);
  } finally {
    turn.close();
    await relay.close();
  }
});

it("reports a rejected announcement without reading replies", async () => {
  const relay = await fakeRelay(403);
  const answer = vi.fn();
  const turn = openRelayTurn({
    config: { server: relay.server, label: "laptop", announce: "notice", reply: "reply", item: "fixture" },
    token: async () => "fixture-access-token",
    deadline: () => Date.now() + 60_000,
    onAnswer: answer,
  });
  try {
    await vi.waitFor(() => expect(turn.note()).toBe("The relay declined the announcement (HTTP 403)."));
    expect(relay.authorizations).toHaveLength(1);
    expect(answer).not.toHaveBeenCalled();
  } finally {
    turn.close();
    await relay.close();
  }
});
