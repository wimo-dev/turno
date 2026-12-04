import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SEALED_FORMAT, SealError, seal, unseal } from "../src/sealed.js";

// scrypt that counts its calls: the tests see whether a key was derived before a file was refused.
const derived = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const scrypt = (...args: Parameters<typeof actual.scrypt>) => {
    derived.count++;
    return actual.scrypt(...args);
  };
  return { ...actual, scrypt };
});
beforeEach(() => {
  derived.count = 0;
});

const PASS = "correct horse battery staple";
const PAYLOAD = { kind: "test", cookies: [{ name: "sid", value: "session-value-1234" }] };

describe("the sealed session envelope (scrypt + AES-256-GCM)", () => {
  it("round-trips, with nothing of the payload in the file", async () => {
    const text = await seal(PAYLOAD, PASS);
    expect(text).not.toContain("session-value-1234");
    // Quoted: the ciphertext is base64, which has no quotes but can hold "sid" by chance.
    expect(text).not.toContain('"sid"');
    const env = JSON.parse(text);
    expect(env).toMatchObject({
      format: SEALED_FORMAT,
      version: 1,
      cipher: "aes-256-gcm",
      kdf: { name: "scrypt", N: 131072, r: 8, p: 1 },
    });
    expect(await unseal(text, PASS)).toEqual(PAYLOAD);
  }, 30_000);

  it("uses a fresh salt and IV each time", async () => {
    const [a, b] = [JSON.parse(await seal(PAYLOAD, PASS)), JSON.parse(await seal(PAYLOAD, PASS))];
    expect(a.kdf.salt).not.toBe(b.kdf.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.data).not.toBe(b.data);
  }, 30_000);

  it("refuses a wrong passphrase, a changed ciphertext and a changed header alike", async () => {
    const text = await seal(PAYLOAD, PASS);
    await expect(unseal(text, "wrong passphrase!!")).rejects.toThrow("wrong passphrase, or the file was changed");
    const env = JSON.parse(text);
    const flipped = Buffer.from(env.data, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    await expect(unseal(JSON.stringify({ ...env, data: flipped.toString("base64") }), PASS)).rejects.toThrow(SealError);
    // A header the attacker lowers (cheaper KDF) is authenticated data: it fails too.
    await expect(unseal(JSON.stringify({ ...env, kdf: { ...env.kdf, N: 1024 } }), PASS)).rejects.toThrow(
      /wrong passphrase, or the file was changed/,
    );
  }, 60_000);

  it("refuses short passphrases, other files and costs past its ceiling, before any work", async () => {
    await expect(seal(PAYLOAD, "short")).rejects.toThrow(/at least 12 characters/);
    await expect(unseal("not json", PASS)).rejects.toThrow(/not a turno-browser session export/);
    await expect(unseal(JSON.stringify({ format: "other" }), PASS)).rejects.toThrow(
      /not a turno-browser session export/,
    );
    const env = JSON.parse(await seal(PAYLOAD, PASS));
    await expect(unseal(JSON.stringify({ ...env, version: 2 }), PASS)).rejects.toThrow(/newer turno-browser/);
    await expect(unseal(JSON.stringify({ ...env, kdf: { ...env.kdf, N: 2 ** 24 } }), PASS)).rejects.toThrow(/damaged/);
    await expect(unseal(JSON.stringify({ ...env, kdf: { ...env.kdf, N: 1000 } }), PASS)).rejects.toThrow(/damaged/);
  }, 30_000);

  it("takes no cost parameters past what export writes, and refuses them before deriving a key", async () => {
    // A header written by hand: no export (and no key derivation) is needed to refuse it.
    const env = {
      format: SEALED_FORMAT,
      version: 1,
      kdf: { name: "scrypt", N: 2 ** 17, r: 8, p: 1, salt: "AAAAAAAAAAAAAAAAAAAAAA==" },
      cipher: "aes-256-gcm",
      iv: "AAAAAAAAAAAAAAAA",
      data: "",
      tag: "AAAAAAAAAAAAAAAAAAAAAA==",
    };
    for (const kdf of [{ N: 2 ** 18 }, { N: 2 ** 20 }, { r: 16 }, { r: 32 }, { r: 4 }, { p: 2 }, { N: 1 }])
      await expect(unseal(JSON.stringify({ ...env, kdf: { ...env.kdf, ...kdf } }), PASS)).rejects.toThrow(/damaged/);
    expect(derived.count).toBe(0);
  });

  it("refuses a tag cut short or an IV of another length as damaged, before deriving a key", async () => {
    const env = JSON.parse(await seal(PAYLOAD, PASS));
    derived.count = 0;
    const tag = Buffer.from(env.tag, "base64");
    for (const bytes of [12, 8, 4])
      await expect(
        unseal(JSON.stringify({ ...env, tag: tag.subarray(0, bytes).toString("base64") }), PASS),
      ).rejects.toThrow(/damaged/);
    for (const bytes of [8, 16])
      await expect(unseal(JSON.stringify({ ...env, iv: randomBytes(bytes).toString("base64") }), PASS)).rejects.toThrow(
        /damaged/,
      );
    expect(derived.count).toBe(0);
  }, 30_000);

  it("opens a file sealed with a lower N, which the header check allows, when its tag is valid", async () => {
    // Sealed by hand the way seal does, with N 2^16 instead of export's 2^17.
    const header = {
      format: SEALED_FORMAT,
      version: 1,
      kdf: { name: "scrypt", N: 2 ** 16, r: 8, p: 1, salt: randomBytes(16).toString("base64") },
      cipher: "aes-256-gcm",
      iv: randomBytes(12).toString("base64"),
    };
    const key = scryptSync(PASS, Buffer.from(header.kdf.salt, "base64"), 32, {
      N: 2 ** 16,
      r: 8,
      p: 1,
      maxmem: 256 * 2 ** 16 * 8,
    });
    const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
    cipher.setAAD(Buffer.from(JSON.stringify(header)));
    const data = Buffer.concat([cipher.update(JSON.stringify(PAYLOAD), "utf8"), cipher.final()]);
    const text = JSON.stringify({
      ...header,
      data: data.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    });
    expect(await unseal(text, PASS)).toEqual(PAYLOAD);
    expect(derived.count).toBe(1);
  }, 30_000);
});
