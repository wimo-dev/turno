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
