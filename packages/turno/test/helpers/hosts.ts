import { fakeCommand } from "./cli.js";
import type { Sandbox } from "./sandbox.js";

/**
 * A fake `ssh`: it writes its argv to $HOME/ssh-argv and, like sshd with a POSIX login shell, runs
 * its last argument with `/bin/sh -c` in a fake remote home, with the programs of $HOME/remote/bin
 * first on its PATH. FAKE_SSH picks what every host does; FAKE_SSH_HOSTS ("desk=key devbox=slow")
 * overrides it for the aliases it names. `ssh -G -- <alias>` prints the alias as its own HostName
 * on port 22, with the sandbox's known_hosts.
 */
export const FAKE_SSH = `
if [ "$1" = "-G" ]; then
  for a; do alias=$a; done
  printf 'hostname %s\nport 22\nuserknownhostsfile ~/.ssh/known_hosts\n' "$alias"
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
remote="$HOME/remote"
case "$mode" in
  banner) echo 'Welcome to devbox' ;;
  no-turno) remote="$HOME/bare"; mkdir -p "$remote" ;;
  slow) sleep 1.5 ;;
  auth)
    echo '# Tailscale SSH requires an additional check.' >&2
    echo '# To authenticate, visit: https://login.tailscale.com/a/abc123' >&2
    exec sleep 60 ;;
  hang) exec sleep 60 ;;
  linger) sleep 3 >&2 & exit 0 ;;
  wait) echo $$ > "$HOME/ssh-pid"; exec sleep 30 ;;
  no-base64) exec env -i HOME="$remote" PATH=/nonexistent SHELL= /bin/sh -c "$last" ;;
  key) echo 'Host key verification failed.' >&2; exit 255 ;;
  no-route) echo "ssh: Could not resolve hostname $alias: Name or service not known" >&2; exit 255 ;;
esac
exec env -i HOME="$remote" PATH="$remote/bin:/usr/bin:/bin" SHELL= /bin/sh -c "$last"
`;

/** A turno on a fake host: its version, the profiles it lists (with an email, which no command may show) and a running mcpd. */
export const FAKE_TURNO = (version: string) => `#!/bin/sh
case "$*" in
  "version --json") echo '{"name":"turno","version":"${version}","node":"v24.0.0"}' ;;
  "profile list --json --no-auth-check") echo '[{"name":"work","email":"me@example.com"},{"name":"personal"}]' ;;
  "profile list --json") echo '[{"name":"work","email":"me@example.com"},{"name":"personal","email":null}]' ;;
  "mcp daemon status --json") echo '{"running":true}' ;;
  *) exit 2 ;;
esac
`;

/** The fake ssh on PATH, and in the fake remote home ($HOME/remote) a turno 9.8.7 and a turno-browser 1.2.3. */
export function installFakeRemote(sb: Sandbox): void {
  fakeCommand(sb, "ssh", FAKE_SSH);
  sb.write("remote/.local/bin/turno", FAKE_TURNO("9.8.7"), 0o755);
  sb.write("remote/.local/bin/turno-browser", "#!/bin/sh\necho 'turno-browser 1.2.3'\n", 0o755);
}
