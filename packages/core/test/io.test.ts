import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { needsAnswer, quietOnClosedPipe } from "../src/cli/io.js";

const stream = () => new EventEmitter() as unknown as NodeJS.WriteStream;
const pipeError = (code: string) => Object.assign(new Error(`write ${code}`), { code });

afterEach(() => vi.restoreAllMocks());

describe("a closed pipe on stdout", () => {
  it("exits quietly with 0 when the reader is gone (turno --help | head)", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const out = stream();
    quietOnClosedPipe(out);
    out.emit("error", pipeError("EPIPE"));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("leaves any other stream error to Node", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const out = stream();
    quietOnClosedPipe(out);
    expect(() => out.emit("error", pipeError("EIO"))).toThrow("write EIO");
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("a question turno will not ask", () => {
  const message = (here?: { env: NodeJS.ProcessEnv; tty?: boolean }) => {
    try {
      needsAnswer("export", "the passphrase on stdin", here);
    } catch (err) {
      return (err as Error).message;
    }
  };

  it("names the agent variable and TURNO_NO_INPUT=0 on a terminal a person could answer", () => {
    expect(message({ env: { CLAUDECODE: "1" }, tty: true })).toBe(
      "export needs an answer: CLAUDECODE is set (an agent session), so turno will not ask; a person at this terminal can run it with TURNO_NO_INPUT=0, or pass the passphrase on stdin",
    );
  });

  it("keeps the plain message without a terminal, for TURNO_NO_INPUT, or without the command's env", () => {
    const plain = "export needs an answer; pass the passphrase on stdin (or run it in a terminal)";
    expect(message({ env: { CLAUDECODE: "1" }, tty: false })).toBe(plain);
    expect(message({ env: { CLAUDECODE: "1", TURNO_NO_INPUT: "1" }, tty: true })).toBe(plain);
    expect(message()).toBe(plain);
  });
});
