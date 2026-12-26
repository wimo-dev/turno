import { writeFileSync } from "node:fs";
import { PaceRoute } from "../../dist/pace-route.js";

// Loaded only in the rewrite test's child process. Observe the call that sends the final URL.
const releases = new Map();
const charge = PaceRoute.prototype.charge;
PaceRoute.prototype.charge = function (request, to, go) {
  const path = new URL(to).pathname;
  if (!["/api/b", "/x/e", "/x/g/2"].includes(path)) return charge.call(this, request, to, go);
  return charge.call(this, request, to, () => {
    // Use the same clock as PaceGate.release and the wait in PaceRoute.pass.
    const times = releases.get(path) ?? [];
    times.push(Date.now());
    releases.set(path, times);
    go();
    if (times.length === 2) writeFileSync(process.env.TURNO_TEST_RELEASES, JSON.stringify(Object.fromEntries(releases)));
  });
};
