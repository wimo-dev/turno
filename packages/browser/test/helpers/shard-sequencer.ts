/**
 * The order and the split of the browser suite. CI runs the suite in parts on runners of their own
 * (`TURNO_BROWSER_SHARD`, such as "2/6"). Vitest's own split gives each part as many files, and
 * here one file can take 300 times as long as another: with the timings below, its six parts would
 * take from 3 to 8 minutes. This one deals the files out longest first, each to the part with the
 * least time so far, from shard-timings.json (seconds per file on a CI run of main; `node
 * scripts/browser-timings.mjs` refreshes it). macOS reads shard-timings-macos.json instead: there a
 * slow file takes from 1.1 to 4 times its Linux time, and the ratio varies far more across the
 * rest, so the Linux timings leave its parts uneven (`node scripts/browser-timings.mjs --macos`
 * refreshes it from several nightlies). A file with no timing counts
 * as the mean file. A stale timing can only make the parts less even: every file still lands in
 * exactly one part.
 */
import { readFileSync } from "node:fs";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { assignShards, costOf, longestFirst, type Timings, timingKey, timingsFile } from "./shard-plan.js";

const TIMINGS: Timings = JSON.parse(
  readFileSync(new URL(timingsFile(process.platform), new URL("../", import.meta.url)), "utf8"),
);

export class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard, root } = this.ctx.config;
    if (!shard) return files;
    const parts = assignShards(
      files.map((spec) => timingKey(root, spec.moduleId)),
      TIMINGS,
      shard.count,
    );
    return files.filter((spec) => parts.get(timingKey(root, spec.moduleId)) === shard.index - 1);
  }

  // Longest first, so the two workers of a part end close together. Vitest does that from its
  // cache of earlier runs, which a CI runner does not have; there the timings stand in for it.
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    if (files.every((spec) => this.ctx.cache.getTestSpecificationResult(spec))) return super.sort(files);
    const { root } = this.ctx.config;
    const order = longestFirst(costOf(TIMINGS));
    return [...files].sort((a, b) => order(timingKey(root, a.moduleId), timingKey(root, b.moduleId)));
  }
}
