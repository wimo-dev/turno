import { describe, expect, it } from "vitest";
import { group } from "../src/cli/group.js";
import { type Io, UsageError } from "../src/cli/io.js";

const io: Io = { out: () => {}, err: () => {}, env: {}, isTty: false };

describe("a command group", () => {
  it("calls a name the object prototype has an unknown command, not a subcommand", async () => {
    const ran: string[] = [];
    const g = group("demo", "A demo group.", {
      list: {
        summary: "List them",
        run: async (args) => {
          ran.push(["list", ...args].join(" "));
          return 0;
        },
      },
    });
    for (const sub of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const run = g.run([sub, "foo"], io);
      await expect(run, sub).rejects.toBeInstanceOf(UsageError);
      await expect(run, sub).rejects.toThrow(`unknown demo command '${sub}'`);
    }
    expect(await g.run(["list", "foo"], io)).toBe(0);
    expect(ran).toEqual(["list foo"]);
  });
});
