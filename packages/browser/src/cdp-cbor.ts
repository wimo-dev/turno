/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * turno: derived from packages/playwright-core/src/server/cborCodec.ts of Flashwright
 * (https://github.com/xcodebeast/flashwright, commit af826c536d4b4cb6447242da65164506e9d1acfd), a fork of
 * Playwright. Changed for turno: typed without `any`, renamed exports, and comments reworded; the
 * encoding and decoding are the same.
 */

import { isAscii, isUtf8 } from "node:buffer";

/**
 * Chromium's DevTools protocol in its own CBOR form (--remote-debugging-pipe=cbor), see
 * third_party/inspector_protocol/crdtp/cbor.h. Over a JSON pipe the browser converts every message
 * to CBOR and back; this codec lets the pipe carry CBOR instead. Messages decode to what JSON.parse()
 * gives for the same message in JSON mode, and encode to what the browser makes of
 * JSON.stringify(): strings outside ASCII as UTF-16, binary values as base64 strings, numbers that
 * are not finite as null.
 */

export type CdpValue = null | boolean | number | string | CdpValue[] | { [key: string]: CdpValue };

/** A map or an array is wrapped in an envelope: tag 24, then a byte string with a 32-bit length. */
const ENVELOPE_HEADER_SIZE = 7;
const MAJOR_UNSIGNED = 0;
const MAJOR_NEGATIVE = 1;
const MAJOR_BYTE_STRING = 2;
const MAJOR_STRING = 3;
const TAG_BASE64 = 22;
const TAG_ENVELOPE = 24;

let scratch = Buffer.allocUnsafe(64 * 1024);
let position = 0;

function reserve(size: number): void {
  if (position + size <= scratch.length) return;
  const grown = Buffer.allocUnsafe(Math.max(scratch.length * 2, position + size));
  scratch.copy(grown, 0, 0, position);
  scratch = grown;
}

function writeHeader(major: number, value: number): void {
  reserve(5);
  if (value < 24) {
    scratch[position++] = (major << 5) | value;
  } else if (value < 0x100) {
    scratch[position++] = (major << 5) | 24;
    scratch[position++] = value;
  } else if (value < 0x10000) {
    scratch[position++] = (major << 5) | 25;
    scratch.writeUInt16BE(value, position);
    position += 2;
  } else {
    scratch[position++] = (major << 5) | 26;
    scratch.writeUInt32BE(value, position);
    position += 4;
  }
}

function writeString(value: string): void {
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength === value.length) {
    writeHeader(MAJOR_STRING, byteLength);
    reserve(byteLength);
    position += scratch.write(value, position, byteLength, "latin1");
  } else {
    // UTF-16 keeps unpaired surrogates, as JSON's escapes do.
    writeHeader(MAJOR_BYTE_STRING, value.length * 2);
    reserve(value.length * 2);
    position += scratch.write(value, position, value.length * 2, "utf16le");
  }
}

/**
 * What JSON.stringify() does with a property's value before writing it (SerializeJSONProperty):
 * toJSON(key), then boxed primitives unwrapped. SKIP stands for what it leaves out.
 */
const SKIP = Symbol("skip");

// The intrinsics, read once, so a value cannot change how it is unwrapped.
const numberValueOf = Number.prototype.valueOf;
const stringValueOf = String.prototype.valueOf;
const booleanValueOf = Boolean.prototype.valueOf;
const bigintValueOf = BigInt.prototype.valueOf;

/** Whether the value has the internal slot that the intrinsic reads (it throws when not). */
function hasSlot(intrinsic: () => unknown, value: object): boolean {
  try {
    Reflect.apply(intrinsic, value, []);
    return true;
  } catch {
    return false;
  }
}

function jsonValue(value: unknown, key: string): unknown {
  if ((typeof value === "object" && value !== null) || typeof value === "function" || typeof value === "bigint") {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") value = Reflect.apply(toJSON, value, [key]);
  }
  if (typeof value === "object" && value !== null) {
    // By internal slot, as the spec reads boxed primitives: ToNumber and ToString for the first
    // two (they call the object's own methods, as JSON.stringify does), the slot for the others.
    if (hasSlot(numberValueOf, value)) value = Number(value);
    else if (hasSlot(stringValueOf, value)) value = String(value);
    else if (hasSlot(booleanValueOf, value)) value = Reflect.apply(booleanValueOf, value, []);
    else if (hasSlot(bigintValueOf, value)) value = Reflect.apply(bigintValueOf, value, []);
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return SKIP;
  if (typeof value === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
  return value;
}

let writing = new Set<unknown>();

/** `depth`: the message itself is 0, as the browser counts (see STACK_LIMIT). */
function writeValue(value: unknown, depth: number): void {
  // The browser refuses a message with a value deeper than its limit; it is never cut short here.
  if (depth > STACK_LIMIT)
    throw new CdpCborError(
      `A protocol message nested more than ${STACK_LIMIT} deep (a value at depth ${depth}) cannot be sent over the CBOR pipe`,
    );
  if (typeof value === "string") {
    writeString(value);
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      reserve(1);
      scratch[position++] = 0xf6;
    } else if (Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff) {
      writeHeader(value >= 0 ? MAJOR_UNSIGNED : MAJOR_NEGATIVE, value >= 0 ? value : -1 - value);
    } else {
      reserve(9);
      scratch[position++] = 0xfb;
      scratch.writeDoubleBE(value, position);
      position += 8;
    }
  } else if (typeof value === "boolean") {
    reserve(1);
    scratch[position++] = value ? 0xf5 : 0xf4;
  } else if (value === null) {
    reserve(1);
    scratch[position++] = 0xf6;
  } else {
    // A cycle is refused, as JSON.stringify refuses it.
    if (writing.has(value)) throw new TypeError("Converting circular structure to JSON");
    writing.add(value);
    reserve(ENVELOPE_HEADER_SIZE + 1);
    scratch[position++] = 0xd8;
    scratch[position++] = TAG_ENVELOPE;
    scratch[position++] = (MAJOR_BYTE_STRING << 5) | 26;
    const lengthAt = position;
    position += 4;
    const start = position;
    if (Array.isArray(value)) {
      scratch[position++] = 0x9f;
      // By index up to the length it had, as JSON.stringify() reads arrays.
      const length = value.length;
      for (let i = 0; i < length; i++) {
        const item = jsonValue(value[i], String(i));
        writeValue(item === SKIP ? null : item, depth + 1);
      }
    } else {
      scratch[position++] = 0xbf;
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const item = jsonValue(record[key], key);
        if (item === SKIP) continue;
        writeString(key);
        writeValue(item, depth + 1);
      }
    }
    reserve(1);
    scratch[position++] = 0xff;
    scratch.writeUInt32BE(position - start, lengthAt);
    writing.delete(value);
  }
}

let encoding = false;

/** One protocol message as CBOR, as the browser would make it of JSON.stringify(message). */
export function encodeCdpCbor(message: object): Buffer {
  // A toJSON() or a getter that encodes another message gets a buffer of its own.
  if (encoding) {
    const savedScratch = scratch;
    const savedPosition = position;
    const savedWriting = writing;
    scratch = Buffer.allocUnsafe(1024);
    try {
      encoding = false;
      return encodeCdpCbor(message);
    } finally {
      encoding = true;
      scratch = savedScratch;
      position = savedPosition;
      writing = savedWriting;
    }
  }
  encoding = true;
  try {
    position = 0;
    writing = new Set();
    const value = jsonValue(message, "");
    // JSON.stringify gives no text for these; a message needs one.
    if (value === SKIP) throw new TypeError("The message has no JSON form");
    writeValue(value, 0);
    return Buffer.from(scratch.subarray(0, position));
  } finally {
    encoding = false;
  }
}

/** The size of the message that starts the buffer, or undefined until its header has arrived. */
export function cdpCborSize(buffer: Buffer): number | undefined {
  if (buffer.length < ENVELOPE_HEADER_SIZE) return undefined;
  if (buffer[0] !== 0xd8 || buffer[1] !== TAG_ENVELOPE || buffer[2] !== ((MAJOR_BYTE_STRING << 5) | 26)) {
    throw new CdpCborError("Unexpected CBOR message header");
  }
  return ENVELOPE_HEADER_SIZE + buffer.readUInt32BE(3);
}

/** A message that is not well-formed protocol CBOR; the pipe cannot read it. */
export class CdpCborError extends Error {}

let offset = 0;
/** The end of what may be read: the frame, or the envelope being read. */
let limit = 0;
/** How deep the reader itself has recursed, whatever depth the protocol counts. */
let nesting = 0;

/**
 * Over JSON, the renderer converts each message from CBOR, which fails for values in containers
 * more than 300 deep (crdtp's kStackLimit, see ParseCBOR); a response then becomes an error.
 */
const STACK_LIMIT = 300;
/** The reader's own limit, so no message can exhaust the stack, an event included. */
const NESTING_LIMIT = 1000;

class StackLimitExceeded {
  constructor(readonly position: number) {}
}

function fail(what: string): never {
  throw new CdpCborError(`Malformed CBOR message: ${what} at byte ${offset}`);
}

function need(count: number): void {
  if (offset + count > limit) fail("truncated");
}

function readByte(bytes: Buffer): number {
  need(1);
  return bytes[offset++]!;
}

function peekByte(bytes: Buffer): number {
  need(1);
  return bytes[offset]!;
}

function readLength(bytes: Buffer, info: number): number {
  if (info < 24) return info;
  if (info === 24) return readByte(bytes);
  if (info === 25) {
    need(2);
    const value = bytes.readUInt16BE(offset);
    offset += 2;
    return value;
  }
  if (info === 26) {
    need(4);
    const value = bytes.readUInt32BE(offset);
    offset += 4;
    return value;
  }
  if (info === 27) {
    need(8);
    const value = bytes.readBigUInt64BE(offset);
    offset += 8;
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail("a number past 2^53");
    return Number(value);
  }
  return fail("an unsupported length");
}

function readString(bytes: Buffer, length: number): string {
  need(length);
  const end = offset + length;
  let result: string | undefined;
  if (length < 32) {
    result = "";
    for (let i = offset; i < end; i++) {
      const code = bytes[i]!;
      if (code > 0x7f) {
        result = undefined;
        break;
      }
      result += String.fromCharCode(code);
    }
  }
  if (result === undefined) {
    const slice = bytes.subarray(offset, end);
    result = isAscii(slice)
      ? slice.toString("latin1")
      : isUtf8(slice)
        ? slice.toString("utf8")
        : readInvalidUtf8(slice);
  }
  offset = end;
  return result;
}

/** Without a tag, a byte string is a string outside ASCII, in UTF-16. */
function readUtf16(bytes: Buffer, length: number): string {
  need(length);
  if (length % 2 !== 0) fail("UTF-16 of an odd length");
  const result = bytes.toString("utf16le", offset, offset + length);
  offset += length;
  return result;
}

/**
 * What the browser's JSON conversion makes of bytes that are not UTF-8 (crdtp's json.cc,
 * HandleString8): it skips a byte that cannot start a sequence, a sequence cut short by the end,
 * one with a byte that does not continue it, and overlong forms of ASCII; it keeps surrogates.
 */
function readInvalidUtf8(bytes: Buffer): string {
  let result = "";
  for (let i = 0; i < bytes.length; i++) {
    let c = bytes[i]!;
    if (c < 0x80) {
      result += String.fromCharCode(c);
      continue;
    }
    let codepoint: number;
    let left: number;
    if ((c & 0xe0) === 0xc0) {
      left = 1;
      codepoint = c & 0x1f;
    } else if ((c & 0xf0) === 0xe0) {
      left = 2;
      codepoint = c & 0x0f;
    } else if ((c & 0xf8) === 0xf0) {
      left = 3;
      codepoint = c & 0x07;
    } else {
      continue;
    }
    if (i + left >= bytes.length) continue;
    let invalid = false;
    while (left > 0) {
      c = bytes[++i]!;
      --left;
      if ((c & 0xc0) !== 0x80) invalid = true;
      codepoint = (codepoint << 6) | (c & 0x3f);
    }
    if (invalid || codepoint <= 0x7f || codepoint > 0x10ffff) continue;
    if (codepoint <= 0xffff) {
      result += String.fromCharCode(codepoint);
    } else {
      codepoint -= 0x10000;
      result += String.fromCharCode((codepoint >> 10) + 0xd800, (codepoint & 0x3ff) + 0xdc00);
    }
  }
  return result;
}

function readKey(bytes: Buffer): string {
  const initial = readByte(bytes);
  const major = initial >> 5;
  if (major === MAJOR_STRING) return readString(bytes, readLength(bytes, initial & 31));
  if (major === MAJOR_BYTE_STRING) return readUtf16(bytes, readLength(bytes, initial & 31));
  return fail("a key that is not a string");
}

/** An envelope: a byte string whose content is exactly one map or array. */
function readEnvelope(bytes: Buffer, depth: number): CdpValue {
  const header = readByte(bytes);
  if (header >> 5 !== MAJOR_BYTE_STRING) fail("an envelope that is not a byte string");
  const length = readLength(bytes, header & 31);
  need(length);
  const end = offset + length;
  const outer = limit;
  limit = end;
  const first = peekByte(bytes);
  if (first !== 0x9f && first !== 0xbf) fail("an envelope that holds no map or array");
  const value = readValue(bytes, depth);
  if (offset !== end) fail("an envelope of the wrong size");
  limit = outer;
  return value;
}

function readValue(bytes: Buffer, depth: number): CdpValue {
  if (depth > STACK_LIMIT) throw new StackLimitExceeded(offset);
  if (++nesting > NESTING_LIMIT) fail("values nested too deep");
  try {
    const initial = readByte(bytes);
    const major = initial >> 5;
    const info = initial & 31;
    switch (major) {
      case MAJOR_UNSIGNED:
        return readLength(bytes, info);
      case MAJOR_NEGATIVE:
        return -1 - readLength(bytes, info);
      case MAJOR_BYTE_STRING:
        return readUtf16(bytes, readLength(bytes, info));
      case MAJOR_STRING:
        return readString(bytes, readLength(bytes, info));
      case 4: {
        if (info !== 31) fail("an array of fixed length");
        const result: CdpValue[] = [];
        while (peekByte(bytes) !== 0xff) result.push(readValue(bytes, depth + 1));
        offset++;
        return result;
      }
      case 5: {
        if (info !== 31) fail("a map of fixed length");
        const result: { [key: string]: CdpValue } = {};
        while (peekByte(bytes) !== 0xff) {
          // Keys are strings, read without the depth check, as crdtp does.
          const key = readKey(bytes);
          const value = readValue(bytes, depth + 1);
          // As JSON.parse() does, `__proto__` is a property like any other.
          if (key === "__proto__") {
            Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
          } else {
            result[key] = value;
          }
        }
        offset++;
        return result;
      }
      case 6: {
        const tag = readLength(bytes, info);
        if (tag === TAG_ENVELOPE) return readEnvelope(bytes, depth);
        if (tag === TAG_BASE64) {
          const header = readByte(bytes);
          if (header >> 5 !== MAJOR_BYTE_STRING) fail("binary data that is not a byte string");
          const length = readLength(bytes, header & 31);
          need(length);
          const result = bytes.toString("base64", offset, offset + length);
          offset += length;
          return result;
        }
        return fail("a tag the protocol does not use");
      }
      default: {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 27) {
          need(8);
          const value = bytes.readDoubleBE(offset);
          offset += 8;
          return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
        }
        if (info === 26) {
          need(4);
          const value = bytes.readFloatBE(offset);
          offset += 4;
          return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
        }
        return fail("an unsupported value");
      }
    }
  } finally {
    nesting--;
  }
}

/**
 * One protocol message from CBOR, as JSON.parse() would give it from the browser's JSON. The
 * buffer is exactly one frame; anything else throws CdpCborError.
 */
export function decodeCdpCbor(buffer: Buffer): CdpValue {
  offset = 0;
  limit = buffer.length;
  nesting = 0;
  if (cdpCborSize(buffer) !== buffer.length) fail("a frame of the wrong size");
  try {
    return readValue(buffer, 0);
  } catch (error) {
    if (!(error instanceof StackLimitExceeded)) throw error;
    return stackLimitExceededMessage(buffer, error.position);
  }
}

/**
 * The error response the renderer sends instead of a response it cannot convert to JSON. An event
 * it cannot convert crashes the renderer; one that arrives here is given as it is, within the
 * reader's own limit.
 */
function stackLimitExceededMessage(bytes: Buffer, at: number): CdpValue {
  const message: { id?: CdpValue; sessionId?: CdpValue } = {};
  offset = ENVELOPE_HEADER_SIZE;
  limit = bytes.length;
  nesting = 0;
  if (readByte(bytes) !== 0xbf) fail("a message that is not a map");
  while (peekByte(bytes) !== 0xff) {
    const key = readKey(bytes);
    if (key === "id" || key === "sessionId") message[key] = readValue(bytes, 0);
    else skipValue(bytes);
  }
  if (message.id === undefined) {
    offset = 0;
    nesting = 0;
    return readValue(bytes, Number.NEGATIVE_INFINITY);
  }
  const error = {
    code: -32000,
    message: `Failed to convert response to JSON: CBOR: stack limit exceeded at position ${at}`,
  };
  return message.sessionId === undefined
    ? { id: message.id, error }
    : { id: message.id, error, sessionId: message.sessionId };
}

/** Skips a value, within the same bounds as reading it; an envelope is skipped by its length. */
function skipValue(bytes: Buffer): void {
  if (++nesting > NESTING_LIMIT) fail("values nested too deep");
  try {
    const initial = readByte(bytes);
    const major = initial >> 5;
    const info = initial & 31;
    if (major === MAJOR_UNSIGNED || major === MAJOR_NEGATIVE) {
      readLength(bytes, info);
    } else if (major === MAJOR_BYTE_STRING || major === MAJOR_STRING) {
      const length = readLength(bytes, info);
      need(length);
      offset += length;
    } else if (major === 6) {
      const tag = readLength(bytes, info);
      if (tag !== TAG_ENVELOPE && tag !== TAG_BASE64) fail("a tag the protocol does not use");
      skipValue(bytes);
    } else if (major === 4 || major === 5) {
      if (info !== 31) fail("a container of fixed length");
      while (peekByte(bytes) !== 0xff) skipValue(bytes);
      offset++;
    } else if (info === 25 || info === 26 || info === 27) {
      const size = info === 25 ? 2 : info === 26 ? 4 : 8;
      need(size);
      offset += size;
    } else if (info < 20 || info > 23) {
      fail("an unsupported value");
    }
  } finally {
    nesting--;
  }
}
