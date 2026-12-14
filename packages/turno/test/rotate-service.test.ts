import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectChecks } from "../src/cli/commands/doctor.js";
import { ROTATE_SERVICE, installRotate, uninstallRotate } from "../src/cli/commands/rotate-service.js";
import { rotateCommand } from "../src/cli/commands/rotate.js";
import { paths } from "../src/core/paths.js";
import { launchd, plist, plistEnv, plistPath, plistProgram } from "../src/mcpd/launchd.js";
import { systemd, unit, unitEnv, unitPath, unitProgram } from "../src/mcpd/systemd.js";
import { fakeCommand, fakeIo } from "./helpers/cli.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
let calls: string;

const uid = () => process.getuid?.() ?? 0;
const callLog = (): string[] =>
  existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];
const flag = (name: string) => writeFileSync(join(sb.home, name), "");

beforeEach(() => {
  sb = sandbox();
  calls = join(sb.home, "calls.log");
  // Never reach the real service managers: they record their arguments and answer from flag files.
  fakeCommand(
    sb,
    "launchctl",
    `echo "launchctl $*" >> "${calls}"
if [ "$1" = print ]; then
  [ -f "$HOME/launchd-loaded" ] || exit 113
  if [ -f "$HOME/launchd-running" ]; then echo "	state = running"; else echo "	state = not running"; fi
fi`,
  );
  fakeCommand(
    sb,
    "systemctl",
    `echo "systemctl $*" >> "${calls}"
case "$*" in
  "--user is-enabled"*) [ -f "$HOME/unit-enabled" ] || exit 1 ;;
  "--user is-active"*) [ -f "$HOME/unit-active" ] || exit 3 ;;
esac`,
  );
});
afterEach(() => sb.cleanup());

const PLATFORMS = ["darwin", "linux"] as const;
type Platform = (typeof PLATFORMS)[number];
const fileOf = (platform: Platform) =>
  platform === "darwin" ? plistPath(sb.env, ROTATE_SERVICE) : unitPath(sb.env, ROTATE_SERVICE);
const commandsOf = (platform: Platform) =>
  platform === "darwin"
    ? [`launchctl bootstrap gui/${uid()} ${plistPath(sb.env, ROTATE_SERVICE)}`]
    : [
        "systemctl --user daemon-reload",
        "systemctl --user enable turno-rotate.service",
        "systemctl --user restart turno-rotate.service",
      ];
/** Turno's own folder for the copies, and what it holds. */
const backupDir = () => join(paths(sb.env).state, "rotate", "backups");
const backupsOf = () => (existsSync(backupDir()) ? readdirSync(backupDir()) : []);
/** A copy left beside the service file, where the service manager could load it. */
const besideFile = (file: string) => readdirSync(dirname(file)).filter((f) => f !== basename(file));

describe("the service files", () => {
  it("writes a LaunchAgent that runs rotate watch with the installing shell's PATH and waits 180 s on stop", () => {
    const env = { ...sb.env, PATH: "/opt/me/bin:/usr/bin", TURNO_ORCA: "/opt/me/bin/orca-ide", LC_ALL: "C.UTF-8" };
    const text = plist({ program: ["/opt/me/bin/turno"], env }, ROTATE_SERVICE);
    expect(plistPath(env, ROTATE_SERVICE)).toBe(join(sb.home, "Library/LaunchAgents/dev.turno.rotate.plist"));
    expect(text).toContain("<string>dev.turno.rotate</string>");
    expect(plistProgram(text)).toEqual(["/opt/me/bin/turno", "rotate", "watch"]);
    expect(plistEnv(text)).toMatchObject({
      PATH: "/opt/me/bin:/usr/bin",
      TURNO_ORCA: "/opt/me/bin/orca-ide",
      LC_ALL: "C.UTF-8",
    });
    expect(plistEnv(text).TURNO_ROTATE_SERVICE).toBe("launchd");
    expect(text).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(text).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(text).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>180<\/integer>/);
    // A stop leaves a tmux server the watcher started, and the session in it, running.
    expect(text).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/);
    // Both streams go to the one log the watcher keeps with its state.
    const log = join(paths(env).state, "rotate", "watch.log");
    expect(text).toMatch(new RegExp(`<key>StandardOutPath</key>\\s*<string>${log}</string>`));
    expect(text).toMatch(new RegExp(`<key>StandardErrorPath</key>\\s*<string>${log}</string>`));
  });

  it("writes a systemd user unit that restarts always and waits 180 s on stop", () => {
    const env = { ...sb.env, PATH: "/opt/me/bin:/usr/bin", XDG_CONFIG_HOME: join(sb.home, "xdg") };
    expect(unitPath(env, ROTATE_SERVICE)).toBe(join(sb.home, "xdg/systemd/user/turno-rotate.service"));
    const text = unit({ program: ["/opt/my dir/node", "/srv/turno/main.js"], env }, ROTATE_SERVICE);
    expect(unitProgram(text)).toEqual(["/opt/my dir/node", "/srv/turno/main.js", "rotate", "watch"]);
    expect(unitEnv(text)).toMatchObject({ PATH: "/opt/me/bin:/usr/bin", TURNO_ROTATE_SERVICE: "systemd" });
    expect(text).toContain("Restart=always");
    expect(text).toContain("TimeoutStopSec=180");
    expect(text).toContain("KillMode=process");
    expect(text).toContain("WantedBy=default.target");
  });

  it("leaves the mcpd service files as they were, byte for byte", () => {
    const env = { HOME: "/home/me", PATH: "/usr/bin" };
    expect(plist({ program: ["/usr/bin/turno"], env })).toMatchInlineSnapshot(`
      "<?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0">
        <dict>
          <key>Label</key>
          <string>dev.turno.mcpd</string>
          <key>ProgramArguments</key>
          <array>
            <string>/usr/bin/turno</string>
            <string>mcp</string>
            <string>daemon</string>
            <string>run</string>
          </array>
          <key>EnvironmentVariables</key>
          <dict>
            <key>PATH</key>
            <string>/usr/bin</string>
            <key>HOME</key>
            <string>/home/me</string>
            <key>TURNO_MCPD_SERVICE</key>
            <string>launchd</string>
          </dict>
          <key>RunAtLoad</key>
          <true/>
          <key>KeepAlive</key>
          <dict>
            <key>SuccessfulExit</key>
            <false/>
          </dict>
          <key>ThrottleInterval</key>
          <integer>10</integer>
          <key>ProcessType</key>
          <string>Interactive</string>
          <key>StandardOutPath</key>
          <string>/home/me/.local/state/turno/logs/mcpd.stdout.log</string>
          <key>StandardErrorPath</key>
          <string>/home/me/.local/state/turno/logs/mcpd.stderr.log</string>
        </dict>
      </plist>
      "
    `);
    expect(unit({ program: ["/usr/bin/turno"], env })).toMatchInlineSnapshot(`
      "[Unit]
      Description=turno MCP gateway (mcpd)
      Documentation=https://github.com/wimo-dev/turno

      [Service]
      Type=simple
      ExecStart="/usr/bin/turno" "mcp" "daemon" "run"
      Environment="PATH=/usr/bin"
      Environment="HOME=/home/me"
      Environment="TURNO_MCPD_SERVICE=systemd"
      Restart=on-failure
      RestartSec=5

      [Install]
      WantedBy=default.target
      "
    `);
    expect(launchd.def.label).toBe("dev.turno.mcpd");
    expect(systemd.def.unit).toBe("turno-mcpd.service");
  });
});

describe.each(PLATFORMS)("turno rotate install and uninstall on %s", (platform) => {
  it("--dry-run prints the file and the commands and changes nothing", async () => {
    const io = fakeIo(sb.env);
    expect(await installRotate(io, { dryRun: true, platform })).toBe(0);
    const out = io.lines.join("\n");
    expect(out).toContain(`would write ${fileOf(platform).replace(sb.home, "~")}`);
    expect(out).toContain(platform === "darwin" ? "<string>dev.turno.rotate</string>" : "ExecStart=");
    for (const command of commandsOf(platform)) expect(out).toContain(command);
    expect(existsSync(fileOf(platform))).toBe(false);
    expect(existsSync(join(sb.home, ".local/state/turno/backups"))).toBe(false);
    expect(callLog().filter((c) => !/show-environment/.test(c))).toEqual([]);
  });

  it("writes the file and runs its commands, once", async () => {
    const io = fakeIo(sb.env);
    expect(await installRotate(io, { platform })).toBe(0);
    const text = readFileSync(fileOf(platform), "utf8");
    const program = (platform === "darwin" ? plistProgram : unitProgram)(text);
    expect(program.slice(-2)).toEqual(["rotate", "watch"]);
    expect(program[0]).toMatch(/^\//);
    // No [rotate] table yet: the service is installed anyway, and says it will idle.
    expect(io.errors.join("\n")).toContain("rotate is off (config.toml has no [rotate] table)");
    expect(statSync(fileOf(platform)).mode & 0o777).toBe(0o644);
    const printed = platform === "darwin" ? [`launchctl print gui/${uid()}/dev.turno.rotate`] : [];
    expect(callLog().filter((c) => !/show-environment/.test(c))).toEqual([...printed, ...commandsOf(platform)]);
    // A second install finds the same file: nothing to copy, the service loads again.
    expect(await installRotate(fakeIo(sb.env), { platform })).toBe(0);
    expect(backupsOf()).toEqual([]);
  });

  it("copies the file it replaces into turno's state folder, never beside it, and says where", async () => {
    const file = fileOf(platform);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "# edited by hand\n");
    const dry = fakeIo(sb.env);
    await installRotate(dry, { dryRun: true, platform });
    expect(dry.lines.join("\n")).toContain(`would back up the existing file to ${backupDir().replace(sb.home, "~")}/`);
    expect(backupsOf()).toEqual([]);

    const io = fakeIo(sb.env);
    expect(await installRotate(io, { platform })).toBe(0);
    const [backup] = backupsOf();
    expect(backup).toMatch(new RegExp(`^${basename(file).replace(/\./g, "\\.")}\\.bak-\\d{14}$`));
    expect(backupsOf()).toHaveLength(1);
    expect(readFileSync(join(backupDir(), backup!), "utf8")).toBe("# edited by hand\n");
    expect(io.lines.join("\n")).toContain(join(backupDir(), backup!).replace(sb.home, "~"));
    expect(readFileSync(file, "utf8")).not.toContain("edited by hand");
    // The service manager's folder holds the service file and nothing else.
    expect(besideFile(file)).toEqual([]);
  });

  it("stops with one line, before it replaces anything, when the copy cannot be made", async () => {
    const file = fileOf(platform);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "# edited by hand\n");
    // A file where the backup folder should be.
    sb.write(".local/state/turno/rotate/backups", "");
    const io = fakeIo(sb.env);
    expect(await installRotate(io, { platform })).toBe(1);
    expect(io.errors).toHaveLength(1);
    expect(io.errors[0]).toMatch(/^turno: could not copy \S+ to \S+ before replacing it: /);
    expect(readFileSync(file, "utf8")).toBe("# edited by hand\n");
    expect(callLog().filter((c) => !/show-environment/.test(c))).toEqual([]);
  });

  it("uninstall stops the service and removes the file; --dry-run only says what it would do", async () => {
    await installRotate(fakeIo(sb.env), { platform });
    flag(platform === "darwin" ? "launchd-loaded" : "unit-enabled");
    writeFileSync(calls, "");

    const dry = fakeIo(sb.env);
    expect(await uninstallRotate(dry, { dryRun: true, platform })).toBe(0);
    expect(dry.lines.join("\n")).toContain("would remove");
    expect(existsSync(fileOf(platform))).toBe(true);
    expect(callLog().filter((c) => !/show-environment/.test(c))).toEqual([]);

    const io = fakeIo(sb.env);
    expect(await uninstallRotate(io, { platform })).toBe(0);
    expect(existsSync(fileOf(platform))).toBe(false);
    expect(callLog()).toContain(
      platform === "darwin"
        ? `launchctl bootout gui/${uid()}/dev.turno.rotate`
        : "systemctl --user disable --now turno-rotate.service",
    );
    const again = fakeIo(sb.env);
    expect(await uninstallRotate(again, { platform })).toBe(0);
    expect(again.lines.join("\n")).toContain("not installed");
  });
});

describe("turno rotate install", () => {
  it("is a rotate subcommand with --dry-run, and an unknown flag is a usage error", async () => {
    const io = fakeIo(sb.env);
    expect(await rotateCommand().run(["install", "--help"], io)).toBe(0);
    expect(io.lines.join("\n")).toContain("--dry-run");
    expect(existsSync(fileOf(process.platform === "darwin" ? "darwin" : "linux"))).toBe(false);
    await expect(rotateCommand().run(["install", "--dryrun"], fakeIo(sb.env))).rejects.toThrow(/unknown option/);
  });

  it("answers a missing service manager with one line, naming the rotate service", async () => {
    const io = fakeIo({ ...sb.env, PATH: join(sb.home, "nothing") });
    expect(await installRotate(io, { platform: "darwin" })).toBe(1);
    expect(io.errors).toEqual(["turno: launchctl was not found on PATH; it is needed to manage the rotate service"]);
  });
});

describe("turno doctor, rotate section", () => {
  const rotateRows = async (platform: Platform) =>
    (await collectChecks(sb.env, { platform })).filter((c) => c.area === "rotate");

  /** Every profile is a Claude Code profile; only `loggedIn` ones answer to `claude auth status`. */
  function profiles(names: string[], loggedIn: string[], table = "[rotate]\n") {
    sb.write(".config/turno/config.toml", `${names.map((n) => `[profiles.${n}]`).join("\n")}\n${table}`);
    fakeCommand(
      sb,
      "claude",
      `case "$CLAUDE_CONFIG_DIR" in
${loggedIn.map((n) => `  */.claude-${n}) echo '{"loggedIn":true,"email":"me@example.com","subscriptionType":"max"}' ;;`).join("\n")}
  *) echo '{"loggedIn":false}' ;;
esac`,
    );
  }

  it("shows no rotate section without a [rotate] table, and asks the service manager nothing", async () => {
    profiles(["work", "personal"], ["work", "personal"], "");
    expect(await rotateRows("darwin")).toEqual([]);
    expect(callLog()).toEqual([]);
  });

  it("is one line when the table says enabled = false", async () => {
    profiles(["work", "personal"], ["work", "personal"], "[rotate]\nenabled = false\n");
    const rows = await rotateRows("darwin");
    expect(rows.map((r) => r.text)).toEqual(["rotate is off: [rotate] says enabled = false"]);
  });

  it.each(PLATFORMS)(
    "says an empty pool has no profile to rotate to, and a missing service, on %s",
    async (platform) => {
      profiles(["work", "personal"], []);
      const rows = await rotateRows(platform);
      const empty = rows.find((r) => r.text.includes("no profile to rotate to on this host"));
      expect(empty).toMatchObject({ level: "warn" });
      expect(empty?.text).toContain("none of the 2 pool profiles is logged in");
      const missing = rows.find((r) => r.text.includes("not installed as a service"));
      expect(missing).toMatchObject({ level: "warn", hint: "turno rotate install" });
      expect(rows[0]).toMatchObject({ level: "ok", text: expect.stringContaining("[rotate] table in config.toml") });
    },
  );

  it("counts the pool profiles that are logged in, leaving out the excluded one", async () => {
    profiles(
      ["work", "personal", "side", "shared"],
      ["work", "personal", "shared"],
      '[rotate]\nexclude = ["shared"]\n',
    );
    const rows = await rotateRows("linux");
    expect(rows.find((r) => r.text.includes("pool profiles logged in"))).toMatchObject({
      level: "ok",
      text: "rotate: 2 of 3 pool profiles logged in (personal, work)",
    });
    expect(rows.some((r) => r.text.includes("no profile to rotate to"))).toBe(false);
  });

  it("says one logged in profile has nothing to rotate to either", async () => {
    profiles(["work", "personal"], ["work"]);
    const rows = await rotateRows("linux");
    expect(rows.find((r) => r.text.includes("no profile to rotate to"))?.text).toContain("only work is logged in");
  });

  it.each([
    ["darwin", "launchd-loaded", "launchd-running"],
    ["linux", "unit-enabled", "unit-active"],
  ] as const)(
    "tells a running service from one that is installed and not running on %s",
    async (platform, loaded, running) => {
      profiles(["work", "personal"], ["work", "personal"]);
      await installRotate(fakeIo(sb.env), { platform });
      flag(loaded);
      const stopped = (await rotateRows(platform)).find((r) => r.text.includes("not running"));
      expect(stopped).toMatchObject({ level: "warn", hint: "turno rotate install" });
      expect(stopped?.text).toContain(fileOf(platform).replace(sb.home, "~"));

      flag(running);
      const rows = await rotateRows(platform);
      expect(rows.find((r) => r.text.includes("watcher running"))).toMatchObject({ level: "ok" });
      expect(rows.some((r) => r.text.includes("not running") || r.text.includes("not installed"))).toBe(false);
    },
  );

  it("finds a terminal driver from the setting and PATH, without running either program", async () => {
    profiles(["work", "personal"], ["work", "personal"]);
    const ran = join(sb.home, "ran.log");
    fakeCommand(sb, "tmux", `echo "tmux $*" >> "${ran}"`);
    fakeCommand(sb, "orca", `echo "orca $*" >> "${ran}"`);
    fakeCommand(sb, "orca-ide", `echo "orca-ide $*" >> "${ran}"`);
    const driver = async (platform: Platform) =>
      (await rotateRows(platform)).find((r) => r.text.includes("terminal driver"));

    expect(await driver("darwin")).toMatchObject({ level: "ok" });
    expect((await driver("darwin"))?.text).toMatch(/orca at \S+\/orca, tmux at \S+\/tmux/);
    // On Linux the Orca program is orca-ide, never the bare orca.
    expect((await driver("linux"))?.text).toMatch(/orca-ide at \S+\/orca-ide, tmux at \S+\/tmux/);
    expect(existsSync(ran)).toBe(false);

    profiles(["work", "personal"], ["work", "personal"], '[rotate]\nterminal = "tmux"\n');
    expect((await driver("linux"))?.text).toMatch(/^rotate: terminal driver: tmux at \S+\/tmux \(terminal = tmux\)$/);
  });

  it("warns when neither Orca nor tmux is there", async () => {
    profiles(["work", "personal"], ["work", "personal"]);
    // Only the fakes and programs that do not exist: whatever this machine has installed stays out of it.
    sb.env.PATH = join(sb.home, "fakebin");
    sb.env.TURNO_ORCA = join(sb.home, "missing/orca");
    sb.env.TURNO_TMUX = join(sb.home, "missing/tmux");
    const none = (await rotateRows("linux")).find((r) => r.text.includes("no terminal driver"));
    expect(none).toMatchObject({ level: "warn" });
    expect(none?.text).toBe("rotate: no terminal driver: orca and tmux not found on PATH (terminal = auto)");
    expect(none?.manual).toContain("TURNO_ORCA");
  });
});

describe("turno rotate watch as a service", () => {
  it("keeps running while rotate is off, so the service manager has nothing to restart", async () => {
    sb.write(".config/turno/config.toml", "");
    const io = fakeIo({ ...sb.env, TURNO_ROTATE_SERVICE: "launchd" });
    class Stopped extends Error {}
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw Object.assign(new Stopped("exit"), { code });
    }) as never);
    let waits = 0;
    const deps = {
      wait: async () => {
        // The third wait is the stop signal, delivered to the handler the watcher registered.
        if (++waits === 3) process.listeners("SIGTERM").at(-1)?.("SIGTERM");
      },
    };
    try {
      const run = rotateCommand(deps as never).run(["watch"], io);
      await expect(run).rejects.toBeInstanceOf(Stopped);
      expect(exit).toHaveBeenCalledWith(0);
      expect(waits).toBe(3);
      expect(io.lines.filter((l) => l.includes("rotate is off"))).toHaveLength(1);
    } finally {
      exit.mockRestore();
    }
  });
});
