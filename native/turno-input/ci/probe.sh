#!/bin/bash
# Runs the probe on a GitHub-hosted macOS runner: as it comes, then with the grants written to
# the runner's TCC database for the probe binary. Refuses to run anywhere else.
set -u
if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ]; then
  echo "probe: refusing, this posts real input and runs only on a GitHub-hosted runner" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
bin="$RUNNER_TEMP/input-probe"
swiftc -O "$here/probe.swift" -o "$bin" || exit 1
codesign -s - --force "$bin"
sw_vers
db="/Library/Application Support/com.apple.TCC/TCC.db"
echo "== TCC entries for input (system database)"
sudo sqlite3 "$db" "select service, client, auth_value from access where service in ('kTCCServiceAccessibility','kTCCServiceListenEvent','kTCCServicePostEvent')" || true
echo "== run 1: the runner as it comes"
"$bin"
echo "exit=$?"
echo "== run 2: grants written for $bin"
for service in kTCCServiceAccessibility kTCCServiceListenEvent kTCCServicePostEvent; do
  sudo sqlite3 "$db" "insert or replace into access (service, client, client_type, auth_value, auth_reason, auth_version, indirect_object_identifier, flags) values ('$service', '$bin', 1, 2, 4, 1, 'UNUSED', 0)" ||
    echo "cannot write $service"
done
"$bin"
echo "exit=$?"
