import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "../src/cli/io.js";
import { MARKER, launcherText, shPath, writeHelperLaunchers, writeLauncher } from "../src/cli/launchers.js";
import { fakeCommand } from "./helpers/cli.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

describe("launchers", () => {
  it("writes the launcher contract", () => {
    const text = launcherText("work", sb.env);
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(text).toContain(MARKER);
    expect(text).toContain('export CLAUDE_CONFIG_DIR="$HOME/.claude-work"');
    expect(text).toContain('export TURNO_PROFILE="work"');
    expect(text).toContain("export TURNO_SESSION_PID=$$");
    expect(text).toContain('export BROWSER="$HOME/.local/bin/turno-open"');
    expect(text).toContain('"$HOME/.claude/projects"');
    expect(text).toContain('"$HOME/.claude/sessions"');
    expect(text).toContain('mkdir -p "$HOME/.local/state/turno/run" && echo work >"$HOME/.local/state/turno/run/$$"');
    expect(text.trimEnd().endsWith('exec claude "$@"')).toBe(true);
  });

  it("quotes paths outside HOME", () => {
    expect(shPath("/opt/my $dir", sb.env)).toBe('"/opt/my \\$dir"');
    expect(shPath(join(sb.home, "a b"), sb.env)).toBe('"$HOME/a b"');
  });

  it("runs claude with the profile env and writes the run record", () => {
    fakeCommand(sb, "claude", 'echo "$CLAUDE_CONFIG_DIR|$TURNO_PROFILE|$TURNO_SESSION_PID|$BROWSER|$*"');
    const file = writeLauncher("work", sb.env);
    expect(statSync(file).mode & 0o777).toBe(0o755);
    // A display, so a Linux launcher exports BROWSER too.
    const out = execFileSync(file, ["--resume", "x"], { env: { ...sb.env, DISPLAY: ":0" }, encoding: "utf8" }).trim();
    const [configDir, profile, pid, browser, args] = out.split("|");
    expect(configDir).toBe(join(sb.home, ".claude-work"));
    expect(profile).toBe("work");
    expect(browser).toBe(join(sb.home, ".local/bin/turno-open"));
    expect(args).toBe("--resume x");
    const record = join(sb.home, ".local/state/turno/run", pid!);
    expect(readFileSync(record, "utf8").trim()).toBe("work");
    expect(existsSync(join(sb.home, ".claude/plugins"))).toBe(true);
  });

  it("on Linux exports BROWSER only when the session has a display, and never passes on TURNO_OPENING", () => {
    fakeCommand(sb, "xdg-open", "exit 0");
    fakeCommand(sb, "claude", 'echo "$BROWSER|$TURNO_OPENING"');
    const file = sb.write("linux-launcher", launcherText("work", sb.env, "claude", "linux"), 0o755);
    const run = (extra: NodeJS.ProcessEnv) =>
      execFileSync(file, [], { env: { ...sb.env, TURNO_OPENING: "1", ...extra }, encoding: "utf8" }).trim();
    const turnoOpen = join(sb.home, ".local/bin/turno-open");
    expect(run({})).toBe("|");
    expect(run({ DISPLAY: ":0" })).toBe(`${turnoOpen}|`);
    expect(run({ WAYLAND_DISPLAY: "wayland-0" })).toBe(`${turnoOpen}|`);
  });

  it("overwrites only files turno generated", () => {
    const file = sb.write(".local/bin/claude-work", "#!/bin/sh\n# my own script\n");
    expect(() => writeLauncher("work", sb.env)).toThrow(UsageError);
    expect(readFileSync(file, "utf8")).toContain("my own script");
    for (const marker of ["Generado por claudio", "Generado por claude-profile", MARKER]) {
      writeFileSync(file, `#!/bin/sh\n# ${marker}: old\n`);
      writeLauncher("work", sb.env);
      expect(readFileSync(file, "utf8")).toBe(launcherText("work", sb.env));
    }
  });

  it("writes turno-auto and turno-open and points the bash claudio-auto and claudio-navegador at turno", () => {
    sb.write(".local/bin/claudio-navegador", '#!/bin/sh\n# Generado por claudio: x\nexec claudio abrir "$@"\n');
    sb.write(".local/bin/claudio-auto", '#!/bin/sh\n# Generado por claudio: x\nexec claudio auto "$@"\n');
    const written = writeHelperLaunchers(sb.env, '"/opt/turno/main.js"');
    expect(written).toEqual(["turno-auto", "turno-open", "claudio-auto", "claudio-navegador"]);
    const bin = join(sb.home, ".local/bin");
    expect(readFileSync(join(bin, "turno-auto"), "utf8")).toContain('exec "/opt/turno/main.js" auto "$@"');
    expect(readFileSync(join(bin, "turno-open"), "utf8")).toContain('exec "/opt/turno/main.js" open "$@"');
    expect(readFileSync(join(bin, "claudio-navegador"), "utf8")).toBe(readFileSync(join(bin, "turno-open"), "utf8"));
    expect(readFileSync(join(bin, "claudio-auto"), "utf8")).toBe(readFileSync(join(bin, "turno-auto"), "utf8"));
  });

  it("leaves a foreign claudio-navegador alone and does not create one", () => {
    const own = sb.write(".local/bin/claudio-navegador", "#!/bin/sh\necho mine\n");
    expect(writeHelperLaunchers(sb.env, "turno")).toEqual(["turno-auto", "turno-open"]);
    expect(readFileSync(own, "utf8")).toContain("mine");
    sb.cleanup();
    sb = sandbox();
    writeHelperLaunchers(sb.env, "turno");
    expect(existsSync(join(sb.home, ".local/bin/claudio-navegador"))).toBe(false);
  });
});
