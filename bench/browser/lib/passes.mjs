// Counts the walks a function makes over a large string, by wrapping the built-in string and
// regular expression methods that read a whole string while the function runs.

/** String searches that start from one end, unless given a start position. */
const SEARCHES = ["includes", "indexOf", "lastIndexOf"];
/** String methods that read the string they are called on from one end. */
const STRING_WALKS = ["search", "split", "replace", "replaceAll", "match", "toLowerCase", "normalize"];

/**
 * Starts counting the walks of strings at least `min` long: a call of one of STRING_WALKS on
 * such a string, a search (SEARCHES) on one with no start position (one from a position inside
 * the string, like the next ">" after a match, is local and not counted), JSON.parse of one, or a
 * regular expression's exec or test on one from lastIndex 0 (its later calls go on from a match).
 * A call made inside a counted call is part of that walk and not counted again. `matchAll` is not
 * wrapped: its iterator walks through exec, which counts it once, when the iterator is first read.
 * `stop()` puts the methods back and returns the counts by method, with `total`.
 */
export function countPasses(min) {
  const counts = {};
  let depth = 0;
  const wrap = (owner, name, label, big) => {
    const original = owner[name];
    owner[name] = function (...args) {
      const counted = depth === 0 && big(this, args);
      if (counted) counts[label] = (counts[label] ?? 0) + 1;
      depth++;
      try {
        return original.apply(this, args);
      } finally {
        depth--;
      }
    };
    return () => {
      owner[name] = original;
    };
  };
  const self = (s) => typeof s === "string" && s.length >= min;
  const first = (_s, args) => typeof args[0] === "string" && args[0].length >= min;
  const undo = [
    ...STRING_WALKS.map((n) => wrap(String.prototype, n, n, (s) => self(String(s)))),
    ...SEARCHES.map((n) =>
      wrap(String.prototype, n, n, (s, args) => {
        const str = String(s);
        const from = args[1];
        // From an end: no position, 0 for a forward search, the length or more for lastIndexOf.
        const atEnd = from === undefined || (n === "lastIndexOf" ? from >= str.length : from === 0);
        return self(str) && atEnd;
      }),
    ),
    wrap(JSON, "parse", "JSON.parse", (_j, args) => typeof args[0] === "string" && args[0].length >= min),
    wrap(RegExp.prototype, "exec", "regexp", (re, args) => first(re, args) && re.lastIndex === 0),
    wrap(RegExp.prototype, "test", "regexp", (re, args) => first(re, args) && re.lastIndex === 0),
  ];
  return {
    counts,
    stop() {
      for (const u of undo) u();
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return { total, ...counts };
    },
  };
}
