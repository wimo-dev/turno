import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { Writable } from "node:stream";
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
  return { chunks, stop, stream };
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
