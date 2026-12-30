import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Redactor, redactStream, variantsOf } from "../src/redact.js";
import { sandbox } from "./helpers/sandbox.js";

const VALUE = "a/ü+ ?";
const LABEL = "example";
const MARK = "[vault: example]";
const CAP = 65_536;

function redactTo(write: (chunk: unknown) => boolean = () => true) {
  const chunks: unknown[] = [];
  const output = (chunk: unknown, encoding?: string | (() => void), callback?: () => void) => {
    chunks.push(chunk);
    const done = typeof encoding === "function" ? encoding : callback;
    done?.();
    return write(chunk);
  };
  const stream = { write: output } as unknown as NodeJS.WritableStream;
  const redactor = new Redactor();
  redactor.add(VALUE, LABEL);
  const stop = redactStream(stream, redactor);
  stops.push(stop);
  return { chunks, redactor, stop, stream };
}

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

const base64 = Buffer.from(VALUE).toString("base64");
const base64url = Buffer.from(VALUE).toString("base64url");
const forms = [
  VALUE,
  encodeURIComponent(VALUE),
  ...variantsOf(VALUE),
  base64,
  base64.replace(/=+$/, ""),
  base64url,
  base64url + (base64.match(/=+$/)?.[0] ?? ""),
];

describe("stderr redaction", () => {
  it.each([...new Set(forms)])("redacts the form %s at every write boundary", (form) => {
    for (const ending of ["\n", ""]) {
      const line = `before: ${form} :after${ending}`;
      const whole = redactTo();
      whole.stream.write(line);
      whole.stop();
      expect(whole.chunks.join("")).toBe(`before: ${MARK} :after${ending}`);
      for (let cut = 1; cut < line.length; cut++) {
        const divided = redactTo();
        divided.stream.write(line.slice(0, cut));
        divided.stream.write(line.slice(cut));
        divided.stop();
        expect(divided.chunks.join(""), `cut at ${cut}`).toBe(whole.chunks.join(""));
      }
    }
  });

  it("writes through the last newline and flushes the tail after 250 ms of idle time", () => {
    vi.useFakeTimers();
    const { stream, chunks } = redactTo();
    stream.write(`first ${VALUE}\nsecond\npartial `);
    expect(chunks.join("")).toBe(`first ${MARK}\nsecond\n`);
    vi.advanceTimersByTime(200);
    stream.write(VALUE);
    vi.advanceTimersByTime(249);
    expect(chunks.join("")).toBe(`first ${MARK}\nsecond\n`);
    vi.advanceTimersByTime(1);
    expect(chunks.join("")).toBe(`first ${MARK}\nsecond\npartial ${MARK}`);
  });

  it("writes a line past the cap in parts and redacts each part", () => {
    const { stream, chunks, stop } = redactTo();
    const prefix = " ".repeat(CAP - VALUE.length);
    stream.write(prefix + VALUE);
    expect(chunks).toEqual([]);
    stream.write(` and ${VALUE}`);
    expect(chunks).toEqual([prefix + MARK]);
    stop();
    expect(chunks).toEqual([prefix + MARK, ` and ${MARK}`]);
  });

  it("writes a partial line when the last redactor stops", () => {
    const { stream, chunks, stop } = redactTo();
    stream.write(VALUE.slice(0, 3));
    stream.write(VALUE.slice(3));
    expect(chunks).toEqual([]);
    stop();
    stream.write(VALUE);
    expect(chunks).toEqual([MARK, VALUE]);
  });

  it("writes a partial line before end finishes and includes the final chunk", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const redactor = new Redactor();
    redactor.add(VALUE, LABEL);
    stops.push(redactStream(stream, redactor));
    await new Promise<void>((resolve) => {
      stream.write(VALUE.slice(0, 3));
      stream.end(VALUE.slice(3), "utf8", resolve);
    });
    expect(chunks.join("")).toBe(MARK);
  });

  it("writes a partial line during process exit with stderr piped or redirected to a file", () => {
    const lib = new URL("../dist/redact.js", import.meta.url).href;
    const code = `import { Redactor, redactStream } from ${JSON.stringify(lib)};
      const r = new Redactor();
      r.add(${JSON.stringify(VALUE)}, ${JSON.stringify(LABEL)});
      redactStream(process.stderr, r);
      process.stderr.write(${JSON.stringify(VALUE.slice(0, 3))});
      process.stderr.write(${JSON.stringify(VALUE.slice(3))});
      if (process.argv[1] === "fatal") throw { message: "fatal example" };
      process.exit(0);`;
    const sb = sandbox();
    try {
      const run = (mode: string, fd: number | "pipe" = "pipe") =>
        spawnSync(process.execPath, ["--input-type=module", "-e", code, mode], {
          encoding: "utf8",
          env: sb.env,
          stdio: ["ignore", "ignore", fd],
        });
      const normal = run("normal");
      expect(normal.status).toBe(0);
      expect(normal.stderr).toBe(MARK);
      const fatal = run("fatal");
      expect(fatal.status).toBe(1);
      expect(fatal.stderr).toBe(`${MARK}{ message: 'fatal example' }\n`);

      const file = sb.write("server.log", "");
      const fd = openSync(file, "a");
      try {
        expect(run("normal", fd).status).toBe(0);
      } finally {
        closeSync(fd);
      }
      expect(readFileSync(file, "utf8")).toBe(MARK);
    } finally {
      sb.cleanup();
    }
  });

  it("writes a partial line before passing a non-text chunk through", () => {
    const { stream, chunks } = redactTo();
    const object = { line: 2 };
    stream.write(VALUE);
    stream.write(object as never);
    stream.write(`${VALUE}\n`);
    expect(chunks).toEqual([MARK, object, `${MARK}\n`]);
  });

  it("decodes a UTF-8 character split across Buffer writes", () => {
    const { stream, chunks } = redactTo();
    const bytes = Buffer.from(`ü before ${VALUE}\n`);
    const split = bytes.lastIndexOf(0xc3) + 1;
    stream.write(bytes.subarray(0, 1));
    stream.write(bytes.subarray(1, split));
    stream.write(bytes.subarray(split));
    expect(chunks.join("")).toBe(`ü before ${MARK}\n`);
  });

  it("buffers Uint8Array writes and the final Uint8Array passed to end", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const redactor = new Redactor();
    redactor.add(VALUE, LABEL);
    stops.push(redactStream(stream, redactor));
    const bytes = new TextEncoder().encode(VALUE);
    const first = runInNewContext("new Uint8Array(bytes)", { bytes: bytes.subarray(0, 3) }) as Uint8Array;
    await new Promise<void>((resolve) => {
      stream.write(first);
      stream.end(bytes.subarray(3), resolve);
    });
    expect(chunks.join("")).toBe(MARK);
  });

  it.each([
    ["DataView", (bytes: ArrayBuffer, offset: number) => new DataView(bytes, offset, 4)],
    ["Uint16Array", (bytes: ArrayBuffer, offset: number) => new Uint16Array(bytes, offset, 2)],
  ] as const)("buffers %s writes and the final view passed to end", async (_name, view) => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const redactor = new Redactor();
    redactor.add(VALUE, LABEL);
    stops.push(redactStream(stream, redactor));
    const bytes = new TextEncoder().encode(`xx${VALUE}\nyy`).buffer;
    stream.write(view(bytes, 2));
    await new Promise<void>((resolve) => stream.end(view(bytes, 6), resolve));
    expect(chunks).toEqual([`${MARK}\n`]);
  });

  it("redacts held and new text when writable is false", () => {
    const { stream, chunks } = redactTo();
    stream.write(VALUE);
    Object.assign(stream, { writable: false });
    stream.write("\n");
    stream.write(`${VALUE}\n`);
    expect(chunks).toEqual([`${MARK}\n`, `${MARK}\n`]);
  });

  it("flushes with every active redactor before removing one", () => {
    const { stream, chunks, stop } = redactTo();
    const other = new Redactor();
    other.add("other value", "other");
    stops.push(redactStream(stream, other));
    stream.write(`${VALUE} and other value`);
    stop();
    expect(chunks).toEqual([`${MARK} and [vault: other]`]);
    stream.write(`${VALUE} and other value\n`);
    expect(chunks.at(-1)).toBe(`${VALUE} and [vault: other]\n`);
  });

  it("keeps a later registration when an earlier stop is called again", () => {
    const { stream, redactor, stop, chunks } = redactTo();
    stop();
    stops.push(redactStream(stream, redactor));
    stop();
    stream.write(`${VALUE}\n`);
    expect(chunks).toEqual([`${MARK}\n`]);
  });

  it("applies each redactor once and stops its registrations independently", () => {
    const { stream, redactor, stop, chunks } = redactTo();
    const text = vi.spyOn(redactor, "text");
    const stopOther = redactStream(stream, redactor);
    stops.push(stopOther);
    stream.write(`${VALUE}\n`);
    expect(text).toHaveBeenCalledTimes(1);
    stop();
    stream.write(`${VALUE}\n`);
    expect(chunks).toEqual([`${MARK}\n`, `${MARK}\n`]);
    stopOther();
    stream.write(`${VALUE}\n`);
    expect(chunks.at(-1)).toBe(`${VALUE}\n`);
  });

  it("keeps a cached write current and listens for exit only while redactors are active", () => {
    const listeners = process.listenerCount("exit");
    const { stream, stop, chunks } = redactTo();
    const cached = stream.write.bind(stream);
    const patched = stream.write;
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    stop();
    expect(process.listenerCount("exit")).toBe(listeners);
    expect(stream.write).toBe(patched);
    cached(VALUE);
    expect(chunks).toEqual([VALUE]);

    const redactor = new Redactor();
    redactor.add(VALUE, LABEL);
    const stopAgain = redactStream(stream, redactor);
    stops.push(stopAgain);
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    expect(stream.write).toBe(patched);
    cached(VALUE);
    cached("\n");
    expect(chunks).toEqual([VALUE, `${MARK}\n`]);
    stopAgain();
    expect(process.listenerCount("exit")).toBe(listeners);
  });

  it("writes partial lines from exit listeners registered before and after redaction", () => {
    const lib = new URL("../dist/redact.js", import.meta.url).href;
    const code = `import { Redactor, redactStream } from ${JSON.stringify(lib)};
      const value = ${JSON.stringify(VALUE)};
      const r = new Redactor();
      r.add(value, ${JSON.stringify(LABEL)});
      process.on("exit", () => process.stderr.write("before: " + value, () => process.stderr.write(" first done")));
      redactStream(process.stderr, r);
      process.on("exit", () => process.stderr.write(" after: " + value, () => process.stderr.write(" done")));
      process.exit(0);`;
    const sb = sandbox();
    try {
      const file = sb.write("server.log", "");
      const fd = openSync(file, "a");
      try {
        const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
          env: sb.env,
          stdio: ["ignore", "ignore", fd],
        });
        expect(run.status).toBe(0);
      } finally {
        closeSync(fd);
      }
      expect(readFileSync(file, "utf8")).toBe(`before: ${MARK} first done after: ${MARK} done`);
    } finally {
      sb.cleanup();
    }
  });

  it("writes text from a redactor and the sink after the outer text, once each", () => {
    const { stream, chunks, redactor } = redactTo((chunk) => {
      if (chunk === `outer ${MARK}\n`) stream.write(`sink ${VALUE}`);
      return true;
    });
    const text = redactor.text.bind(redactor);
    vi.spyOn(redactor, "text").mockImplementation((input) => {
      if (input === `outer ${VALUE}\n`) stream.write(`redactor ${VALUE}`);
      return text(input);
    });
    stream.write(`outer ${VALUE}\npartial ${VALUE}`);
    expect(chunks).toEqual([`outer ${MARK}\n`, `partial ${MARK}`, `redactor ${MARK}`, `sink ${MARK}`]);
  });

  it("redacts a write made by the sink while the last redactor stops", () => {
    const { stream, chunks, stop } = redactTo((chunk) => {
      if (chunk === MARK) stream.write(`sink ${VALUE}`);
      return true;
    });
    stream.write(VALUE);
    stop();
    expect(chunks).toEqual([MARK, `sink ${MARK}`]);
  });

  it.each(["idle", "stop", "end"])("keeps callbacks in write order through %s", async (how) => {
    vi.useFakeTimers();
    const order: string[] = [];
    const finishWrites: (() => void)[] = [];
    const stream = new Writable({
      write(_chunk, _encoding, done) {
        finishWrites.push(done);
      },
    });
    const redactor = new Redactor();
    redactor.add(VALUE, LABEL);
    const stop = redactStream(stream, redactor);
    stops.push(stop);
    stream.write("first\n", () => order.push("first"));
    stream.write(`second\n${VALUE}`, () => order.push("second"));
    stream.write("", () => order.push("empty"));
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(order).toEqual([]);
    finishWrites.shift()?.();
    finishWrites.shift()?.();
    expect(order).toEqual(["first"]);

    if (how === "idle") vi.advanceTimersByTime(250);
    else if (how === "stop") stop();
    else stream.end(() => order.push("end"));

    expect(order).toEqual(["first"]);
    finishWrites.shift()?.();
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(order).toEqual(how === "end" ? ["first", "second", "empty", "end"] : ["first", "second", "empty"]);
  });

  it.each(["hex", "base64", "latin1"] as const)("decodes a string written with %s", (encoding) => {
    const { stream, chunks } = redactTo();
    const bytes = Buffer.from(`before ${VALUE} after\n`);
    stream.write(bytes.subarray(0, 9).toString(encoding), encoding);
    stream.write(bytes.subarray(9).toString(encoding), encoding);
    expect(chunks.join("")).toBe(`before ${MARK} after\n`);
  });

  it("preserves an incomplete UTF-8 character across an empty string write", () => {
    const { stream, chunks } = redactTo();
    const bytes = Buffer.from(`${VALUE}\n`);
    stream.write(bytes.subarray(0, 3));
    stream.write("");
    stream.write(bytes.subarray(3));
    expect(chunks.join("")).toBe(`${MARK}\n`);
  });

  it("calls both callback overloads and reports backpressure only for actual writes", async () => {
    const { stream, chunks } = redactTo(() => false);
    const buffered = vi.fn();
    const written = vi.fn();
    expect(stream.write(VALUE, buffered)).toBe(true);
    expect(stream.write("\n", "utf8", written)).toBe(false);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(chunks).toEqual([`${MARK}\n`]);
    expect(buffered).toHaveBeenCalledTimes(1);
    expect(written).toHaveBeenCalledTimes(1);
  });
});
