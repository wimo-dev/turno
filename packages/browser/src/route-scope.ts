import { upstream } from "./upstream.js";

/**
 * Which addresses a `browser_route` pattern can answer, decided the way Playwright decides it:
 * the glob goes through Playwright's own `resolveGlobToRegexPattern` (the base URL resolved,
 * the host lowercased, `**`, `*`, `?` and `{a,b}` read as `route` reads them), and the regular
 * expression it gives is read back here as an automaton. `reachesSite` then tells whether some
 * address of a site (`scopeSiteKey` in `redact.ts`: a scheme and a host, any subdomain and port of it)
 * matches, and `reachesAny` whether some http(s) address does. A pattern whose expression cannot
 * be read back (`undefined` from `routeScope`) counts as matching every address.
 */
export interface RouteScope {
  reachesSite(site: string): boolean;
  reachesAny(): boolean;
}

/** A character test: one character, or a class of them. */
type Test = { char: string } | { test: (c: string) => boolean };

interface Automaton {
  start: number;
  accept: Set<number>;
  /** Moves that read a character, from each state. */
  moves: Map<number, { test: Test; to: number }[]>;
  /** Moves that read nothing. */
  free: Map<number, number[]>;
}

class Builder {
  private next = 0;
  readonly moves = new Map<number, { test: Test; to: number }[]>();
  readonly free = new Map<number, number[]>();
  state(): number {
    return this.next++;
  }
  move(from: number, test: Test, to: number): void {
    const list = this.moves.get(from) ?? [];
    list.push({ test, to });
    this.moves.set(from, list);
  }
  link(from: number, to: number): void {
    const list = this.free.get(from) ?? [];
    list.push(to);
    this.free.set(from, list);
  }
  /** Reads `text` one character at a time from `from`; returns the state after it. */
  literal(from: number, text: string): number {
    let at = from;
    for (const char of text) {
      const to = this.state();
      this.move(at, { char }, to);
      at = to;
    }
    return at;
  }
  /** Any number of characters that pass `test`, from `from`; returns the state after them. */
  loop(from: number, test: Test): number {
    const to = this.state();
    this.link(from, to);
    this.move(to, test, to);
    return to;
  }
}

const ANY: Test = { test: () => true };
const NOT_SLASH: Test = { test: (c) => c !== "/" };

/** The constructs `globToRegexPattern` writes for the stars of a glob, as automaton pieces. */
const STARS: [string, (b: Builder, from: number) => number][] = [
  // `/**/`: nothing, or one or more characters ending in a slash.
  [
    "((.+/)|)",
    (b, from) => {
      const to = b.state();
      b.link(from, to);
      const inner = b.state();
      b.move(from, ANY, inner);
      b.move(inner, ANY, inner);
      b.move(inner, { char: "/" }, to);
      return to;
    },
  ],
  ["(.*/)", (b, from) => b.literal(b.loop(from, ANY), "/")],
  ["(.*)", (b, from) => b.loop(from, ANY)],
  ["([^/]*)", (b, from) => b.loop(from, NOT_SLASH)],
];

/**
 * The automaton of a regular expression `globToRegexPattern` wrote: `^`, characters (escaped or
 * not), the star constructs of `STARS`, and one level of `(a|b)` from a `{a,b}`. Anything else
 * throws: the caller then counts the pattern as matching everything.
 */
function fromGlobRegex(source: string): Automaton {
  if (!source.startsWith("^") || !source.endsWith("$")) throw new Error("not an anchored glob expression");
  const body = source.slice(1, -1);
  const b = new Builder();
  const start = b.state();
  let i = 0;
  const sequence = (from: number, inGroup: boolean): number => {
    let at = from;
    while (i < body.length) {
      const star = STARS.find(([text]) => body.startsWith(text, i));
      if (star) {
        at = star[1](b, at);
        i += star[0].length;
        continue;
      }
      const c = body[i]!;
      if (c === "|" || c === ")") {
        if (!inGroup) throw new Error(`unexpected ${c}`);
        return at;
      }
      if (c === "(") {
        if (inGroup) throw new Error("nested group");
        i++;
        const end = b.state();
        for (;;) {
          const branch = b.state();
          b.link(at, branch);
          b.link(sequence(branch, true), end);
          if (body[i] === "|") {
            i++;
            continue;
          }
          if (body[i] !== ")") throw new Error("unclosed group");
          i++;
          break;
        }
        at = end;
        continue;
      }
      if (c === "\\") {
        const escaped = body[i + 1];
        if (escaped === undefined) throw new Error("trailing escape");
        at = b.literal(at, escaped);
        i += 2;
        continue;
      }
      if ("^$.*+?[]{}".includes(c)) throw new Error(`unexpected ${c}`);
      at = b.literal(at, c);
      i++;
    }
    if (inGroup) throw new Error("unclosed group");
    return at;
  };
  const end = sequence(start, false);
  return { start, accept: new Set([end]), moves: b.moves, free: b.free };
}

/** Characters of a host label, of user info, and the digits of a port, as an address has them. */
const LABEL: Test = { test: (c) => !"/?#@:.".includes(c) };
const USER_INFO: Test = { test: (c) => !"/?#@".includes(c) };
const DIGIT: Test = { test: (c) => c >= "0" && c <= "9" };
const AUTHORITY: Test = { test: (c) => !"/?#".includes(c) };

/**
 * The addresses of a site: its scheme, `//`, any user info, any subdomains, the host (with or
 * without a final dot), any port, then a slash and anything after it (a request's address always
 * has a path).
 */
function siteAddresses(site: string): Automaton {
  const at = site.indexOf("//");
  if (at === -1) throw new Error(`not a site: ${site}`);
  const b = new Builder();
  const start = b.state();
  const authority = b.literal(start, site.slice(0, at + 2));
  // User info: none, or characters and an `@`.
  const host = b.state();
  b.link(authority, host);
  const user = b.loop(authority, USER_INFO);
  b.move(user, { char: "@" }, host);
  // Subdomains: labels, each ending in a dot.
  const label = b.state();
  b.move(host, LABEL, label);
  b.move(label, LABEL, label);
  b.move(label, { char: "." }, host);
  const name = b.literal(host, site.slice(at + 2));
  // The host as written, or with the dot of a fully qualified name after it.
  const named = b.state();
  b.link(name, named);
  b.move(name, { char: "." }, named);
  // A port, or none.
  const port = b.state();
  b.move(named, { char: ":" }, port);
  const digits = b.state();
  b.move(port, DIGIT, digits);
  b.move(digits, DIGIT, digits);
  const path = b.state();
  b.move(named, { char: "/" }, path);
  b.move(digits, { char: "/" }, path);
  b.move(path, ANY, path);
  return { start, accept: new Set([path]), moves: b.moves, free: b.free };
}

/** Every http(s) address: a scheme, `//`, a non-empty authority, then a slash and anything. */
function httpAddresses(): Automaton {
  const b = new Builder();
  const start = b.state();
  const slashes = b.state();
  b.link(b.literal(start, "http://"), slashes);
  b.link(b.literal(start, "https://"), slashes);
  const authority = b.state();
  b.move(slashes, AUTHORITY, authority);
  b.move(authority, AUTHORITY, authority);
  const path = b.state();
  b.move(authority, { char: "/" }, path);
  b.move(path, ANY, path);
  return { start, accept: new Set([path]), moves: b.moves, free: b.free };
}

/** Characters that stand for the classes above when two classes meet. */
const SAMPLES = "a0/.:@-_%?#~";

function meet(a: Test, b: Test): boolean {
  if ("char" in a) return "char" in b ? a.char === b.char : b.test(a.char);
  if ("char" in b) return a.test(b.char);
  for (const c of SAMPLES) if (a.test(c) && b.test(c)) return true;
  return false;
}

function closure(auto: Automaton, states: Iterable<number>): Set<number> {
  const out = new Set(states);
  const todo = [...out];
  while (todo.length) {
    const s = todo.pop()!;
    for (const to of auto.free.get(s) ?? [])
      if (!out.has(to)) {
        out.add(to);
        todo.push(to);
      }
  }
  return out;
}

/** Whether some string is read to the end by both automata. */
function intersects(a: Automaton, b: Automaton): boolean {
  const seen = new Set<string>();
  const todo: [number, number][] = [];
  const add = (x: number, y: number) => {
    for (const p of closure(a, [x]))
      for (const q of closure(b, [y])) {
        const key = `${p},${q}`;
        if (seen.has(key)) continue;
        seen.add(key);
        todo.push([p, q]);
      }
  };
  add(a.start, b.start);
  while (todo.length) {
    const [p, q] = todo.pop()!;
    if (a.accept.has(p) && b.accept.has(q)) return true;
    for (const m of a.moves.get(p) ?? [])
      for (const n of b.moves.get(q) ?? []) if (meet(m.test, n.test)) add(m.to, n.to);
  }
  return false;
}

/**
 * The addresses `pattern` can answer as a route of a context with `baseURL`, or undefined when
 * Playwright's expression for it cannot be read back (or Playwright rejects the glob).
 */
export function routeScope(pattern: string, baseURL?: string): RouteScope | undefined {
  let auto: Automaton;
  try {
    auto = fromGlobRegex(upstream().core.iso.resolveGlobToRegexPattern(baseURL, pattern));
  } catch {
    return undefined;
  }
  return {
    reachesSite: (site) => intersects(auto, siteAddresses(site)),
    reachesAny: () => intersects(auto, httpAddresses()),
  };
}
