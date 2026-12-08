import { describe, expect, it } from "vitest";
import { decrypt, deriveExportKey, keyOf } from "../src/bitwarden-crypto.js";

/**
 * A known answer from Bitwarden's own test data (bitwarden/clients,
 * libs/importer/src/importers/spec-data/bitwarden-json/account-encrypted-v1.json.ts): the test
 * account's password and salt, its user key wrapped under the stretched master key, and an
 * export's key validation under that user key. The chain runs the same PBKDF2-SHA256, HKDF-Expand
 * stretch and EncString type 2 that a password-protected export uses, so a mistake in any of them
 * fails here. The values are Bitwarden's published test fixtures: no real account, no real key.
 */
const PASSWORD = "asdfasdfasdf";
const SALT = "test@bitwarden.com";
const ITERATIONS = 600_000;
const WRAPPED_USER_KEY =
  "2.Q/2PhzcC7GdeiMHhWguYAQ==|GpqzVdr0go0ug5cZh1n+uixeBC3oC90CIe0hd/HWA/pTRDZ8ane4fmsEIcuc8eMKUt55Y2q/fbNzsYu41YTZzzsJUSeqVjT8/iTQtgnNdpo=|dwI+uyvZ1h/iZ03VQ+/wrGEFYVewBUUl/syYgjsNMbE=";
const KEY_VALIDATION =
  "2.XYas5NIOgNKTbKPcn2+E/Q==|e6PoJgoFFIxr5PCJb9LZ/dtQ81QT+DUqJ6ReaXAeTjYdKzW14h8YYzEFSlgCi0wG|QTJDcPN3MZYl16DVDxV0mYysxWhjHPJozE+PMMeSQgo=";

describe("Bitwarden crypto", () => {
  it("derives, stretches and decrypts Bitwarden's own test vector, and refuses a wrong password", async () => {
    const master = await deriveExportKey(PASSWORD, SALT, ITERATIONS);
    const userKey = decrypt(WRAPPED_USER_KEY, master);
    expect(userKey).toHaveLength(64);
    expect(decrypt(KEY_VALIDATION, keyOf(userKey)).toString("utf8")).toBe("bf088834-a86f-4ad4-9b85-55826a00a40a");

    const wrong = await deriveExportKey(`${PASSWORD}x`, SALT, ITERATIONS);
    expect(() => decrypt(WRAPPED_USER_KEY, wrong)).toThrow(/wrong password/);
  });
});
