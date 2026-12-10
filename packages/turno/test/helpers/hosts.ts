import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fakeCommand } from "./cli.js";
import type { Sandbox } from "./sandbox.js";

/**
 * A fake `ssh`: it writes its argv to $HOME/ssh-argv and, like sshd with a POSIX login shell, runs
 * its last argument with `/bin/sh -c` in a fake remote home. Its PATH holds only $HOME/remote/bin
 * and $HOME/sysbin (the few system tools the scripts need), so no real secret store, Orca or
 * network tool can run. FAKE_SSH picks what every host does; FAKE_SSH_HOSTS ("desk=key
 * devbox=slow") overrides it for the aliases it names; `auth-later` answers the first call and asks
 * to authorize from then on. `ssh -G -- <alias>` prints the alias (or FAKE_SSH_HOSTNAME, read as
 * printf %b) as its HostName on port 22, with the sandbox's known_hosts.
 */
export const FAKE_SSH = `
if [ "$1" = "-G" ]; then
  for a; do alias=$a; done
  printf 'hostname %b\nport 22\nuserknownhostsfile ~/.ssh/known_hosts\n' "\${FAKE_SSH_HOSTNAME:-$alias}"
  exit 0
fi
printf '%s\\n' "$@" > "$HOME/ssh-argv"
for a; do last=$a; done
alias=
prev=
for a; do
  if [ "$prev" = "--" ]; then alias=$a; break; fi
  prev=$a
done
mode=$FAKE_SSH
for pair in $FAKE_SSH_HOSTS; do
  case $pair in "$alias"=*) mode=\${pair#*=} ;; esac
done
if [ "$mode" = auth-later ]; then
  if [ -e "$HOME/ssh-seen-$alias" ]; then mode=auth; else : > "$HOME/ssh-seen-$alias"; mode=healthy; fi
fi
remote="$HOME/remote"
case "$mode" in
  banner) echo 'Welcome to devbox' ;;
  no-turno) remote="$HOME/bare"; mkdir -p "$remote" ;;
  slow) sleep 1.5 ;;
  auth)
    echo '# SSH requires an additional check.' >&2
    echo '# To authenticate, visit: https://login.example.com/a/abc123' >&2
    exec sleep 60 ;;
  hang) exec sleep 60 ;;
  linger) sleep 3 >&2 & exit 0 ;;
  wait) echo $$ > "$HOME/ssh-pid"; exec sleep 30 ;;
  no-base64) exec env -i HOME="$remote" PATH=/nonexistent SHELL= /bin/sh -c "$last" ;;
  key) echo 'Host key verification failed.' >&2; exit 255 ;;
  no-route) echo "ssh: Could not resolve hostname $alias: Name or service not known" >&2; exit 255 ;;
esac
exec env -i HOME="$remote" PATH="$remote/bin:$HOME/sysbin" SHELL= /bin/sh -c "$last"
`;

/**
 * A turno on a fake host: its version, the profiles it lists in sorted order as turno does (with an
 * email, which no command may show), and `mcp daemon status --json` as turno prints it: the gateway's status when mcpd runs, or
 * `{running: false, problems}` with exit 5 when $HOME/mcpd-down exists on the host. Any other
 * command (a profile it opens) writes its argv, one word a line, to $HOME/turno-argv on the host.
 */
export const FAKE_TURNO = (version: string) => `#!/bin/sh
case "$*" in
  "version --json") echo '{"name":"turno","version":"${version}","node":"v24.0.0"}' ;;
  "profile list --json --no-auth-check") echo '[{"name":"personal"},{"name":"work","email":"me@example.com"}]' ;;
  "profile list --json") echo '[{"name":"personal","email":null},{"name":"work","email":"me@example.com"}]' ;;
  "mcp daemon status --json")
    if [ -e "$HOME/mcpd-down" ]; then
      echo '{"running":false,"problems":["no mcpd process"]}'; exit 5
    fi
    echo '{"pid":4242,"version":"${version}","port":47000,"startedAt":"2026-01-01T00:00:00.000Z","sessions":[],"agents":[],"memoryPressure":"normal","instances":[]}' ;;
  *) printf '%s\\n' "$@" > "$HOME/turno-argv"; exit 2 ;;
esac
`;

/**
 * A turno on the fake host released before `profile list --no-auth-check`: it refuses that option
 * as a strict parser does, and runs the usual fake turno for anything else. With `noList`, every
 * `profile list` fails, so the host's profiles cannot be read at all.
 */
export function installOlderTurno(sb: Sandbox, o: { noList?: boolean } = {}): void {
  sb.write("remote/.local/bin/turno-current", FAKE_TURNO("9.8.7"), 0o755);
  sb.write(
    "remote/.local/bin/turno",
    `#!/bin/sh
case "$*" in
  *--no-auth-check*) echo "turno: unknown option '--no-auth-check'" >&2; exit 2 ;;
  ${o.noList ? '"profile list"*) exit 2 ;;' : ""}
esac
exec "$0-current" "$@"
`,
    0o755,
  );
}

/** The system tools a remote script may run on a fake host; nothing that reaches a secret store or the network. */
const SYSTEM_TOOLS = ["base64", "sleep", "touch", "uname", "tail", "cat", "mkdir", "mktemp", "rm"];

/**
 * The fake ssh on PATH, the system tools the fake hosts may use in $HOME/sysbin, and in the fake
 * remote home ($HOME/remote) a turno 9.8.7, a turno-browser 1.2.3 and a secret-tool that answers
 * at once with nothing found.
 */
export function installFakeRemote(sb: Sandbox): void {
  fakeCommand(sb, "ssh", FAKE_SSH);
  const sysbin = join(sb.home, "sysbin");
  mkdirSync(sysbin, { recursive: true });
  for (const tool of SYSTEM_TOOLS) {
    const found = ["/usr/bin", "/bin"].map((dir) => join(dir, tool)).find((file) => existsSync(file));
    if (found) symlinkSync(found, join(sysbin, tool));
  }
  sb.write("remote/bin/secret-tool", "#!/bin/sh\nexit 1\n", 0o755);
  sb.write("remote/.local/bin/turno", FAKE_TURNO("9.8.7"), 0o755);
  sb.write("remote/.local/bin/turno-browser", "#!/bin/sh\necho 'turno-browser 1.2.3'\n", 0o755);
}

/**
 * A tmux on the fake host that keeps its sessions as files in $HOME/tmux-sessions on the host.
 * `has-session -t =<name>` answers from them. `new-session [-d] [-A] -s <name> ...` writes its argv,
 * one word a line, to $HOME/tmux-argv, records the session and runs its last argument with /bin/sh
 * at once, as the session's command; for a session that exists it fails as tmux does: `-A` attaches,
 * which needs a terminal on stdin, and without `-A` the name is taken.
 */
export function installFakeTmux(sb: Sandbox): void {
  sb.write(
    "remote/bin/tmux",
    `#!/bin/sh
sessions="$HOME/tmux-sessions"
if [ "$1" = has-session ]; then [ -e "$sessions/\${3#=}" ]; exit $?; fi
[ "$1" = new-session ] || exit 1
attach=; name=; prev=
for a; do
  [ "$a" = -A ] && attach=1
  [ "$prev" = -s ] && name=$a
  prev=$a
  last=$a
done
if [ -e "$sessions/$name" ]; then
  if [ -n "$attach" ]; then
    [ -t 0 ] || { echo 'open terminal failed: not a terminal' >&2; exit 1; }
    exit 0
  fi
  echo "duplicate session: $name" >&2; exit 1
fi
mkdir -p "$sessions" && : > "$sessions/$name"
printf '%s\\n' "$@" > "$HOME/tmux-argv"
/bin/sh -c "$last" </dev/null >/dev/null 2>&1
exit 0
`,
    0o755,
  );
}
