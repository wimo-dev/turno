import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  pbkdf2 as pbkdf2Cb,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";

/**
 * Bitwarden's password-protected JSON export, as bitwarden/clients writes and reads it
 * (`BaseVaultExportService.buildPasswordExport` and `BitwardenPasswordProtectedImporter`):
 *
 * - The key: PBKDF2-SHA256 of the password, with the export's `salt` taken as the UTF-8 bytes of
 *   its base64 text (not the bytes it encodes), 32 bytes, then stretched as Bitwarden stretches
 *   every 256-bit key: HKDF-Expand with SHA-256 and the info `enc` gives the AES key, `mac` the
 *   HMAC key (no HKDF-Extract).
 * - Each value is an EncString of type 2: `2.<iv>|<ciphertext>|<mac>` in base64, AES-256-CBC with
 *   PKCS#7 padding and a random 16-byte IV, and HMAC-SHA256 over the IV and the ciphertext.
 * - `encKeyValidation_DO_NOT_EDIT` is a random GUID encrypted under the key, so a wrong password
 *   fails before the data is read; `data` is the unencrypted JSON export, encrypted whole.
 *
 * Only PBKDF2 is derived here (node:crypto has no Argon2id on every Node turno-browser runs on): an
 * export made from an account set to Argon2id is refused with what to do instead.
 */

const pbkdf2 = promisify(pbkdf2Cb);

export class BitwardenCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BitwardenCryptoError";
  }
}

/** Bitwarden's KDF types in an export's `kdfType`. */
const PBKDF2_SHA256 = 0;
const ARGON2ID = 1;
/** The iterations an export is written with: Bitwarden's default for PBKDF2. */
const EXPORT_ITERATIONS = 600_000;
/** What an import takes, as Bitwarden's importer bounds it before deriving a key. */
const MIN_ITERATIONS = 5_000;
const MAX_ITERATIONS = 2_000_000;

/** The two halves of a stretched key. */
interface Key {
  enc: Buffer;
  mac: Buffer;
}

/** HKDF-Expand (RFC 5869) with SHA-256, for one block: 32 bytes. */
function expand(prk: Buffer, info: string): Buffer {
  return createHmac("sha256", prk)
    .update(Buffer.concat([Buffer.from(info, "utf8"), Buffer.from([1])]))
    .digest();
}

/** The stretched key of a password and an export's salt text. */
export async function deriveExportKey(password: string, salt: string, iterations: number): Promise<Key> {
  const master = await pbkdf2(Buffer.from(password, "utf8"), Buffer.from(salt, "utf8"), iterations, 32, "sha256");
  return { enc: expand(master, "enc"), mac: expand(master, "mac") };
}

/** A key of 64 bytes (AES key, then HMAC key), as Bitwarden keeps a symmetric key. */
export function keyOf(bytes: Buffer): Key {
  if (bytes.length !== 64) throw new BitwardenCryptoError("a Bitwarden key has 64 bytes");
  return { enc: bytes.subarray(0, 32), mac: bytes.subarray(32) };
}

/** An EncString of type 2 of `plain`. */
function encrypt(plain: Buffer | string, key: Key, iv: Buffer = randomBytes(16)): string {
  const cipher = createCipheriv("aes-256-cbc", key.enc, iv);
  const data = Buffer.concat([
    cipher.update(typeof plain === "string" ? Buffer.from(plain, "utf8") : plain),
    cipher.final(),
  ]);
  const mac = createHmac("sha256", key.mac)
    .update(Buffer.concat([iv, data]))
    .digest();
  return `2.${iv.toString("base64")}|${data.toString("base64")}|${mac.toString("base64")}`;
}

/** What an EncString of type 2 holds; a wrong key and a changed value give the same error. */
export function decrypt(text: string, key: Key): Buffer {
  const m = /^2\.([A-Za-z0-9+/=]+)\|([A-Za-z0-9+/=]+)\|([A-Za-z0-9+/=]+)$/.exec(text);
  if (!m) throw new BitwardenCryptoError("the export is encrypted in a way turno-browser does not read");
  const [iv, data, mac] = [m[1]!, m[2]!, m[3]!].map((part) => Buffer.from(part, "base64")) as [Buffer, Buffer, Buffer];
  if (iv.length !== 16 || mac.length !== 32 || !data.length || data.length % 16)
    throw new BitwardenCryptoError("the export is damaged");
  const expected = createHmac("sha256", key.mac)
    .update(Buffer.concat([iv, data]))
    .digest();
  if (!timingSafeEqual(expected, mac)) throw new BitwardenCryptoError("wrong password, or the file was changed");
  try {
    const decipher = createDecipheriv("aes-256-cbc", key.enc, iv);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new BitwardenCryptoError("wrong password, or the file was changed");
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when a parsed file is a password-protected Bitwarden export (whatever its KDF). */
export function isPasswordProtected(v: unknown): boolean {
  return isObject(v) && v.encrypted === true && v.passwordProtected === true;
}

/** `clearText` (an unencrypted Bitwarden JSON export) as a password-protected export. */
export async function sealBitwardenExport(
  clearText: string,
  password: string,
  options: { iterations?: number } = {},
): Promise<string> {
  const iterations = options.iterations ?? EXPORT_ITERATIONS;
  const salt = randomBytes(16).toString("base64");
  const key = await deriveExportKey(password, salt, iterations);
  const file = {
    encrypted: true,
    passwordProtected: true,
    salt,
    kdfType: PBKDF2_SHA256,
    kdfIterations: iterations,
    encKeyValidation_DO_NOT_EDIT: encrypt(randomUUID(), key),
    data: encrypt(clearText, key),
  };
  return `${JSON.stringify(file, null, "  ")}\n`;
}

/**
 * The unencrypted export inside a password-protected one. The KDF parameters are checked before
 * a key is derived (the file chooses them), and the password against the key validation before
 * the data is read. Errors never quote the file.
 */
export async function openBitwardenExport(file: Record<string, unknown>, password: string): Promise<string> {
  const { salt, kdfType, kdfIterations, encKeyValidation_DO_NOT_EDIT: validation, data } = file;
  if (typeof salt !== "string" || !salt || typeof validation !== "string" || typeof data !== "string")
    throw new BitwardenCryptoError("the password-protected Bitwarden export is damaged (a field is missing)");
  if (kdfType === ARGON2ID)
    throw new BitwardenCryptoError(
      "the export was made with Argon2id, which turno-browser does not derive: export again as unencrypted JSON (and delete it once imported)",
    );
  if (kdfType !== PBKDF2_SHA256)
    throw new BitwardenCryptoError("the export uses a key derivation turno-browser does not know");
  if (
    typeof kdfIterations !== "number" ||
    !Number.isInteger(kdfIterations) ||
    kdfIterations < MIN_ITERATIONS ||
    kdfIterations > MAX_ITERATIONS
  )
    throw new BitwardenCryptoError(
      `the export asks for ${MIN_ITERATIONS} to ${MAX_ITERATIONS} PBKDF2 iterations, as Bitwarden writes, and this one does not`,
    );
  if (!password.trim()) throw new BitwardenCryptoError("the password is empty");
  const key = await deriveExportKey(password, salt, kdfIterations);
  decrypt(validation, key);
  return decrypt(data, key).toString("utf8");
}
