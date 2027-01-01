import { describe, expect, it } from "vitest";
import { type CdpValue, CdpCborError, cdpCborSize, decodeCdpCbor, encodeCdpCbor } from "../src/cdp-cbor.js";

// The oracle: what the codec decodes is what JSON.parse() gives for the same message in JSON mode.
const viaJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const roundTrip = (value: object): CdpValue => decodeCdpCbor(encodeCdpCbor(value));

// A value in `levels` arrays, the innermost holding 1.
const nested = (levels: number): unknown => {
  let value: unknown = 1;
  for (let i = 0; i < levels; i++) value = [value];
  return value;
};

const envelope = (body: Buffer): Buffer => {
  const head = Buffer.from([0xd8, 0x18, 0x5a, 0, 0, 0, 0]);
  head.writeUInt32BE(body.length, 3);
  return Buffer.concat([head, body]);
};

// The message with `key` set to a value in `levels` arrays, written by hand as the browser writes
// containers: the encoder refuses a message deeper than the browser's limit.
function deepFrame(message: Record<string, unknown>, key: string, levels: number): Buffer {
  const mark = "the-deep-value";
  const shallow = encodeCdpCbor({ ...message, [key]: mark });
  const markBytes = Buffer.concat([Buffer.from([0x60 + mark.length]), Buffer.from(mark)]);
  const at = shallow.indexOf(markBytes);
  let value: Buffer = Buffer.from([0x01]);
  for (let i = 0; i < levels; i++) value = envelope(Buffer.concat([Buffer.from([0x9f]), value, Buffer.from([0xff])]));
  return envelope(Buffer.concat([shallow.subarray(7, at), value, shallow.subarray(at + markBytes.length)]));
}

// A small seeded generator, so a failing case can be replayed from its seed.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHARS = [
  "a",
  "Z",
  "0",
  " ",
  '"',
  "\\",
  "\n",
  "\u0000",
  "\u007f",
  "é",
  "ß",
  "中",
  "😀",
  "\ud800",
  "\udc00",
  "\u2028",
];

function randomString(r: () => number): string {
  const length = Math.floor(r() * (r() < 0.1 ? 200 : 12));
  let s = "";
  for (let i = 0; i < length; i++)
    s += r() < 0.6 ? String.fromCharCode(32 + Math.floor(r() * 95)) : CHARS[Math.floor(r() * CHARS.length)];
  return s;
}

function randomNumber(r: () => number): number {
  const pick = Math.floor(r() * 9);
  switch (pick) {
    case 0:
      return Math.floor(r() * 24);
    case 1:
      return Math.floor(r() * 70000);
    case 2:
      return -Math.floor(r() * 70000) - 1;
    case 3:
      return 0x7fffffff + Math.floor(r() * 10);
    case 4:
      return -0x80000000 - Math.floor(r() * 10);
    case 5:
      return (r() - 0.5) * 1e6;
    case 6:
      return Number.MAX_SAFE_INTEGER - Math.floor(r() * 3);
    case 7:
      return [-0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 5e-324, 1.7976931348623157e308][
        Math.floor(r() * 6)
      ]!;
    default:
      return r();
  }
}

function randomValue(r: () => number, depth: number): unknown {
  const pick = Math.floor(r() * (depth > 5 ? 5 : 8));
  switch (pick) {
    case 0:
      return null;
    case 1:
      return r() < 0.5;
    case 2:
    case 3:
      return randomNumber(r);
    case 4:
      return randomString(r);
    case 5:
    case 6: {
      const out: Record<string, unknown> = {};
      const n = Math.floor(r() * 6);
      for (let i = 0; i < n; i++) {
        const key = r() < 0.05 ? "__proto__" : randomString(r);
        out[key] = r() < 0.05 ? undefined : randomValue(r, depth + 1);
      }
      return out;
    }
    default: {
      const n = Math.floor(r() * 6);
      return Array.from({ length: n }, () => (r() < 0.05 ? undefined : randomValue(r, depth + 1)));
    }
  }
}

describe("CDP CBOR codec", () => {
  it("decodes to JSON.parse(JSON.stringify()) on 5,000 seeded random messages", () => {
    for (let seed = 1; seed <= 5000; seed++) {
      const r = rng(seed);
      const message = { id: seed, method: "Runtime.evaluate", params: { value: randomValue(r, 0) } };
      const got = roundTrip(message);
      if (JSON.stringify(got) !== JSON.stringify(viaJson(message))) {
        throw new Error(`seed ${seed} differs`);
      }
      expect(got).toEqual(viaJson(message));
    }
  });

  it("keeps the shapes JSON gives: -0, integers past 32 bits, values that are not finite, lone surrogates", () => {
    const message = {
      zero: -0,
      big: 2 ** 31,
      small: -(2 ** 31) - 1,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      lone: "a\ud800b",
      astral: "😀",
      list: [undefined, () => 1, Symbol("s")],
      skipped: undefined,
    };
    expect(roundTrip(message)).toEqual(viaJson(message));
    expect(Object.is((roundTrip({ v: -0 }) as { v: number }).v, 0)).toBe(true);
  });

  it("applies toJSON and unwraps boxed values as JSON.stringify does", () => {
    const message = {
      when: new Date(0),
      boxed: [new Number(3), new String("s"), new Boolean(false)],
      custom: { toJSON: (key: string) => `key:${key}` },
    };
    expect(roundTrip(message)).toEqual(viaJson(message));
  });

  it("reads __proto__ as an own property, as JSON.parse does", () => {
    const parsed = JSON.parse('{"__proto__":{"x":1}}');
    const got = roundTrip(parsed) as Record<string, unknown>;
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
    expect(Object.keys(got)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(got, "__proto__")?.value).toEqual({ x: 1 });
  });

  it("refuses a BigInt, as JSON.stringify does", () => {
    expect(() => encodeCdpCbor({ v: 1n })).toThrow(TypeError);
    expect(() => JSON.stringify({ v: 1n })).toThrow(TypeError);
  });

  it("encodes a message from inside a toJSON without corrupting the outer one", () => {
    const inner = { id: 2, method: "Inner" };
    const message = {
      id: 1,
      params: {
        toJSON: () => {
          expect(decodeCdpCbor(encodeCdpCbor(inner))).toEqual(inner);
          return { ok: true };
        },
      },
    };
    expect(roundTrip(message)).toEqual({ id: 1, params: { ok: true } });
  });

  it("carries a 200 KB script and a long non-ASCII string", () => {
    const script = "x".repeat(200_000);
    const text = "é中".repeat(50_000);
    const message = { id: 7, method: "Page.addScriptToEvaluateOnNewDocument", params: { source: script, text } };
    expect(roundTrip(message)).toEqual(message);
  });

  it("tells the size of a message from its first 7 bytes, and waits for them", () => {
    const bytes = encodeCdpCbor({ id: 1, result: { value: "abc" } });
    expect(cdpCborSize(bytes.subarray(0, 6))).toBeUndefined();
    expect(cdpCborSize(bytes.subarray(0, 7))).toBe(bytes.length);
    expect(cdpCborSize(Buffer.concat([bytes, Buffer.from([0xd8])]))).toBe(bytes.length);
    expect(() => cdpCborSize(Buffer.from('{"id":1}\0'))).toThrow(/header/);
  });

  it("answers a response nested past 300 levels with the error the browser gives", () => {
    expect(decodeCdpCbor(deepFrame({ id: 9, result: 0, sessionId: "S" }, "result", 302))).toEqual({
      id: 9,
      error: { code: -32000, message: expect.stringMatching(/^Failed to convert response to JSON: CBOR: stack limit/) },
      sessionId: "S",
    });
    const event = decodeCdpCbor(deepFrame({ method: "E", params: 0 }, "params", 302)) as { method: string };
    expect(event.method).toBe("E");
  });

  it("writes a value 300 deep, the browser's limit, and refuses one 301 deep with an error naming the depth", () => {
    // The message is depth 0 and its params depth 1, so 299 arrays put the innermost value at 300.
    const at300 = { id: 4, method: "Runtime.evaluate", params: nested(299) };
    const frame = encodeCdpCbor(at300);
    expect(decodeCdpCbor(frame)).toEqual(viaJson(at300));
    expect(frame.equals(deepFrame({ id: 4, method: "Runtime.evaluate", params: 0 }, "params", 299))).toBe(true);
    let error: unknown;
    try {
      encodeCdpCbor({ id: 5, method: "Runtime.evaluate", params: nested(300) });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CdpCborError);
    expect((error as Error).message).toBe(
      "A protocol message nested more than 300 deep (a value at depth 301) cannot be sent over the CBOR pipe",
    );
    expect((error as Error).message).not.toContain("\n");
    // A value nested under an object key counts the same way.
    expect(() => encodeCdpCbor({ id: 6, params: { a: nested(298) } })).not.toThrow();
    expect(() => encodeCdpCbor({ id: 6, params: { a: nested(299) } })).toThrow(/at depth 301\)/);
    // Refused whole: the next message encodes as if the deep one never came.
    expect(decodeCdpCbor(encodeCdpCbor({ id: 7, method: "M" }))).toEqual({ id: 7, method: "M" });
  });

  it("reads strings the browser sends as UTF-8, base64 binaries and 32-bit floats", () => {
    // A map {"s": "é", "b": tag 22 bytes [1,2,3], "f": float32 1.5} in an envelope, as Chromium writes them.
    const body = Buffer.from([
      0xbf, 0x61, 0x73, 0x62, 0xc3, 0xa9, 0x61, 0x62, 0xd6, 0x43, 0x01, 0x02, 0x03, 0x61, 0x66, 0xfa, 0x3f, 0xc0, 0x00,
      0x00, 0xff,
    ]);
    const head = Buffer.from([0xd8, 0x18, 0x5a, 0, 0, 0, body.length]);
    expect(decodeCdpCbor(Buffer.concat([head, body]))).toEqual({ s: "é", b: "AQID", f: 1.5 });
  });

  it("skips bytes that are not UTF-8 as the browser's JSON conversion does", () => {
    // "a", a lone continuation byte, a cut sequence, an overlong "/", then "b", padded past 32 bytes.
    const raw = Buffer.concat([
      Buffer.from("a"),
      Buffer.from([0x80, 0xe4, 0xb8, 0x41, 0xc0, 0xaf]),
      Buffer.from("b".repeat(30)),
    ]);
    const body = Buffer.concat([Buffer.from([0xbf, 0x61, 0x76, 0x78, raw.length]), raw, Buffer.from([0xff])]);
    const head = Buffer.from([0xd8, 0x18, 0x5a, 0, 0, 0, body.length]);
    expect(decodeCdpCbor(Buffer.concat([head, body]))).toEqual({ v: `a${"b".repeat(30)}` });
  });

  it("uses JSON's own rules where a value could change them: toJSON's own call, boxed values by slot", () => {
    const sneaky = Object.assign(() => 1, { call: () => 2 });
    const boxed = Object.assign(new Boolean(false), { valueOf: () => true });
    const message = { a: { toJSON: sneaky }, b: boxed, c: Object.create(Number.prototype) };
    expect(roundTrip({ a: message.a, b: message.b })).toEqual(viaJson({ a: message.a, b: message.b }));
    expect(() => encodeCdpCbor({ toJSON: () => undefined })).toThrow(TypeError);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => encodeCdpCbor(cycle)).toThrow(/circular/);
    expect(() => JSON.stringify(cycle)).toThrow(/circular/);
  });
});

const hex = (text: string): Buffer => Buffer.from(text.replace(/\s/g, ""), "hex");
function framed(body: Buffer): Buffer {
  const head = Buffer.from([0xd8, 0x18, 0x5a, 0, 0, 0, 0]);
  head.writeUInt32BE(body.length, 3);
  return Buffer.concat([head, body]);
}

describe("CDP CBOR codec on malformed input", () => {
  const malformed: Array<[string, Buffer]> = [
    ["an empty buffer", Buffer.alloc(0)],
    ["an array that never closes", hex("d8185a00000001 9f")],
    ["a map that never closes", hex("d8185a00000003 bf 6161")],
    ["a frame shorter than its size", hex("d8185a00000001 bfff")],
    ["a frame with bytes after it", hex("d8185a00000002 bfff 01")],
    ["an envelope with bytes after its map", framed(hex("bfff01"))],
    ["a string past the end", framed(hex("bf 6161 6201 ff"))],
    ["UTF-16 of an odd length", framed(hex("bf 6161 4361 0062 ff"))],
    ["a key that is not a string", framed(hex("bf 01 01 ff"))],
    ["a tag the protocol does not use", framed(hex(`bf 6161 ${"c0".repeat(5000)}01 ff`))],
    ["an envelope holding a number", framed(hex("bf 6161 d8185a00000001 01 ff"))],
    ["a number past 2^53", framed(hex("bf 6161 1b0020000000000001 ff"))],
    ["an unsupported simple value", framed(hex("bf 6161 f8 ff"))],
    ["a fixed-length array", framed(hex("bf 6161 8101 ff"))],
  ];
  for (const [what, bytes] of malformed) {
    it(`refuses ${what}`, () => {
      expect(() => decodeCdpCbor(bytes)).toThrow(CdpCborError);
    });
  }

  it("bounds the reader's own recursion, for an event nested past the protocol's limit too", () => {
    // Past the reader's limit of 1000.
    const event = deepFrame({ method: "E", params: 0 }, "params", 1100);
    expect(() => decodeCdpCbor(event)).toThrow(CdpCborError);
    const response = decodeCdpCbor(deepFrame({ id: 3, result: 0 }, "result", 1100)) as { error: { code: number } };
    expect(response.error.code).toBe(-32000);
  });

  it("only returns or throws CdpCborError on 20,000 mutated frames, each within a short time", () => {
    const r = rng(77);
    const seeds = Array.from({ length: 50 }, (_, i) =>
      encodeCdpCbor({ id: i, params: randomValue(rng(i + 1), 0) as object }),
    );
    const started = Date.now();
    for (let i = 0; i < 20_000; i++) {
      const base = Buffer.from(seeds[i % seeds.length]!);
      const flips = 1 + Math.floor(r() * 4);
      for (let k = 0; k < flips; k++) base[Math.floor(r() * base.length)] = Math.floor(r() * 256);
      const cut = r() < 0.2 ? base.subarray(0, Math.floor(r() * base.length)) : base;
      try {
        decodeCdpCbor(cut);
      } catch (error) {
        if (!(error instanceof CdpCborError))
          throw new Error(`case ${i}: ${(error as Error).name}: ${(error as Error).message}`);
      }
    }
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});
