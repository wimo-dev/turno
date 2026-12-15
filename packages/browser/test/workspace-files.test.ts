import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { checkWrite, writeNoFollow } from "../src/workspace-files.js";

// Windows has no O_NOFOLLOW, and links need privileges there.
it.skipIf(process.platform === "win32")(
  "writes no file through a link put where it goes, nor into a broken linked folder",
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "turno-files-")));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, "ws");
    mkdirSync(ws);
    writeFileSync(join(dir, "outside.txt"), "kept");
    symlinkSync(join(dir, "outside.txt"), join(ws, "late.txt")); // as if put there after the check
    await expect(writeNoFollow(join(ws, "late.txt"), "x")).rejects.toThrow();
    expect(readFileSync(join(dir, "outside.txt"), "utf8")).toBe("kept");
    symlinkSync(join(dir, "missing"), join(ws, "gone")); // a linked folder that does not exist yet
    await expect(checkWrite(join(ws, "gone", "f.txt"), [ws])).rejects.toThrow("through a link");
    await checkWrite(join(ws, "new", "f.txt"), [ws]);
    await writeNoFollow(join(ws, "f.txt"), "y");
    expect(readFileSync(join(ws, "f.txt"), "utf8")).toBe("y");
    if (process.platform !== "linux") return; // a link by the root's name in another case does not make it fold case
    mkdirSync(join(dir, "out"));
    symlinkSync(ws, join(dir, "wS"));
    symlinkSync(join(dir, "out"), join(dir, "WS"));
    await checkWrite(join(dir, "WS", "f.txt"), [ws]); // another folder: upstream's own check refuses it
  },
);
