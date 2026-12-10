import { readFileSync } from "node:fs";
import type { Page } from "patchright-core";
import { describe, expect, it } from "vitest";
import { SIGN_OUT_WORDS, signedInCheck } from "../src/health-detect.js";

/** The sign-out link or form a sign-in by hand looks for, in English, Spanish and Portuguese. */

/** A page whose links are the given addresses; `locator` matches `a[href*="word" i]` like a browser. */
const pageWith = (hrefs: string[]) =>
  ({
    url: () => "https://portal.example.com/inicio?x=1",
    locator: (selector: string) => ({
      count: async () => {
        const words = [...selector.matchAll(/a\[href\*="([^"]+)" i\]/g)].map((m) => m[1]!);
        return hrefs.filter((h) => words.some((w) => h.toLowerCase().includes(w))).length;
      },
    }),
  }) as unknown as Pick<Page, "url" | "locator">;

describe("signedInCheck", () => {
  it("finds a sign-out link in English, Spanish or Portuguese", async () => {
    for (const href of ["/account/logout", "/Seguridad/CerrarSesion.aspx", "/conta/encerrar-sessao", "/LogOff"])
      expect(await signedInCheck(pageWith([href])), href).toMatchObject({ url: "https://portal.example.com/inicio" });
    expect(await signedInCheck(pageWith(["/ayuda", "/perfil"]))).toBeUndefined();
  });

  it("keeps the in-page copy of the word list in step", () => {
    const source = readFileSync(new URL("../src/human-input.ts", import.meta.url), "utf8");
    const list = /const signOutLink = \[([\s\S]*?)\]/.exec(source)![1]!;
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(SIGN_OUT_WORDS);
  });
});
