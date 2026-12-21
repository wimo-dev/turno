import { writeFileSync } from "node:fs";
import { PaceRoute } from "../../dist/pace-route.js";

// Loaded only in the rewrite test's child process. Observe the call that sends the final URL.
const releases = [];
const charge = PaceRoute.prototype.charge;
PaceRoute.prototype.charge = function (request, to, go) {
  if (new URL(to).pathname !== "/x/e") return charge.call(this, request, to, go);
  return charge.call(this, request, to, () => {
    releases.push(performance.now());
    go();
    if (releases.length === 2) writeFileSync(process.env.TURNO_TEST_RELEASES, releases.join("\n"));
  });
};
