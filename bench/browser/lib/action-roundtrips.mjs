export function summarize(samples) {
  if (!samples.length) throw new Error("No action measurements");
  const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1];
  const stats = (key) => ({
    p50: percentile(
      samples.map((sample) => sample[key]),
      0.5,
    ),
    p95: percentile(
      samples.map((sample) => sample[key]),
      0.95,
    ),
  });
  return { samples: samples.length, cdp: stats("cdp"), ms: stats("ms") };
}

/** Paired on minus off differences and percentile-bootstrap intervals for each quantile. */
export function pairedSummary(pairs, resamples = 10_000) {
  if (pairs.length < 5 || !Number.isInteger(resamples) || resamples < 1) throw new Error("Not enough paired samples");
  let seed = 1;
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const quantile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
  const out = { samples: pairs.length };
  for (const key of ["ms", "cdp"]) {
    const diffs = pairs.map(({ off, on }) => on[key] - off[key]);
    const boot = { p50: [], p95: [] };
    for (let i = 0; i < resamples; i++) {
      const sample = diffs.map(() => diffs[Math.floor(random() * diffs.length)]);
      for (const [name, p] of [
        ["p50", 0.5],
        ["p95", 0.95],
      ])
        boot[name].push(quantile(sample, p));
    }
    const ci95 = Object.fromEntries(
      Object.entries(boot).map(([name, values]) => [name, [quantile(values, 0.025), quantile(values, 0.975)]]),
    );
    out[key] = {
      off: summarize(pairs.map((p) => p.off))[key],
      on: summarize(pairs.map((p) => p.on))[key],
      delta: { p50: quantile(diffs, 0.5), p95: quantile(diffs, 0.95) },
      ci95,
    };
  }
  return out;
}
