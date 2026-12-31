/**
 * The top-level entries of a property list's root dictionary, read from an XML or a binary plist
 * (a macOS app's Info.plist). Each key maps to its value when that value is a string, and to null
 * when it is any other plist value, so a caller can tell a key that is missing from one it cannot
 * use. A key given twice keeps its last value, as Python's plistlib reads it.
 *
 * Undefined for anything it cannot read, so a caller that decides from it knows it read nothing:
 * - XML: text that is not UTF-8, or UTF-16 with a byte order mark (the encoding declaration is not
 *   read); a document that is not well-formed XML, with whitespace only as XML defines it (space,
 *   tab, CR, LF) and only the five predefined entities and character references to XML
 *   characters; a declaration other than one document type before the root element; a root that
 *   is not a dictionary, alone or in a plist element; a root entry that is not a key followed by
 *   a plist value element. Values nested inside a root value are only checked as XML.
 * - Binary (bplist00): a trailer, offset table, object or reference out of bounds, or a root that
 *   is not a dictionary whose keys are strings.
 */
export function plistRoot(data: Buffer): ReadonlyMap<string, string | null> | undefined {
  try {
    if (data.subarray(0, 7).toString("latin1") === "bplist0") return binaryRoot(data);
    return xmlRoot(text(data));
  } catch {
    return undefined;
  }
}

class PlistError extends Error {}

function fail(): never {
  throw new PlistError("not a plist");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UTF16 = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true });

/** The text of an XML plist: UTF-8, or UTF-16 after a byte order mark. Throws when it does not decode. */
function text(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return UTF16.decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return UTF16.decode(swap16(data.subarray(2)));
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return UTF8.decode(data.subarray(3));
  return UTF8.decode(data);
}

/** A copy of UTF-16BE bytes in UTF-16LE order. */
function swap16(bytes: Buffer): Buffer {
  if (bytes.length % 2) fail();
  return Buffer.from(bytes).swap16();
}

interface XmlElement {
  name: string;
  children: (XmlElement | string)[];
}

/** XML's whitespace: space, tab, CR and LF, and nothing else. */
const S = "[ \\t\\r\\n]";
const NAME = "[A-Za-z_:][-\\w.:]*";
const START = new RegExp(`<(${NAME})((?:${S}+${NAME}${S}*=${S}*(?:"[^"]*"|'[^']*'))*)${S}*(/?)>`, "y");
const END = new RegExp(`</(${NAME})${S}*>`, "y");
/** An entity's name stops at the next `&`, `;` or `<`, so the scans never overlap: linear in the text. */
const ENTITY = /&([^;&<]*);|&/g;
/** The values a plist element holds. */
const VALUES = new Set(["string", "data", "date", "integer", "real", "true", "false", "array", "dict"]);
const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/**
 * The element tree of an XML document: comments, processing instructions and one document type
 * before the root element are skipped, CDATA sections and character data become text, entities
 * are decoded. Anything else that is not well-formed throws.
 */
function parseXml(source: string): XmlElement {
  const document: XmlElement = { name: "", children: [] };
  const open: XmlElement[] = [document];
  const current = () => open[open.length - 1] as XmlElement;
  let at = 0;
  let doctype = false;
  while (at < source.length) {
    const lt = source.indexOf("<", at);
    if (lt < 0) {
      current().children.push(entities(source.slice(at)));
      break;
    }
    if (lt > at) current().children.push(entities(source.slice(at, lt)));
    if (source.startsWith("<!--", lt)) {
      at = after(source, "-->", lt + 4);
    } else if (source.startsWith("<![CDATA[", lt)) {
      const end = after(source, "]]>", lt + 9);
      current().children.push(source.slice(lt + 9, end - 3));
      at = end;
    } else if (source.startsWith("<?", lt)) {
      at = after(source, "?>", lt + 2);
    } else if (
      source.startsWith("<!DOCTYPE", lt) &&
      !doctype &&
      document.children.every((c) => typeof c === "string")
    ) {
      doctype = true;
      at = afterDoctype(source, lt + 9);
    } else if (source[lt + 1] === "/") {
      END.lastIndex = lt;
      const match = END.exec(source);
      const closed = open.pop();
      if (!match || open.length === 0 || closed?.name !== match[1]) fail();
      at = END.lastIndex;
    } else {
      START.lastIndex = lt;
      const match = START.exec(source);
      if (!match) fail();
      const element: XmlElement = { name: match[1] as string, children: [] };
      current().children.push(element);
      if (!match[3]) open.push(element);
      at = START.lastIndex;
    }
  }
  if (open.length !== 1) fail();
  const [root, ...rest] = elements(document);
  if (!root || rest.length) fail();
  return root;
}

/** The position just past the next `end` from `from`. */
function after(source: string, end: string, from: number): number {
  const found = source.indexOf(end, from);
  if (found < 0) fail();
  return found + end.length;
}

/** The position just past a document type declaration, with its quoted ids and internal subset. */
function afterDoctype(source: string, from: number): number {
  let depth = 0;
  for (let at = from; at < source.length; at++) {
    const c = source[at];
    if (c === '"' || c === "'") at = after(source, c, at + 1) - 1;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
    else if (c === ">" && depth === 0) return at + 1;
  }
  fail();
}

function entities(raw: string): string {
  return raw.replace(ENTITY, (_whole, name: string | undefined) => {
    if (name === undefined) fail();
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name] as string;
    const code = /^#x([0-9A-Fa-f]+)$/.exec(name)?.[1];
    const decimal = /^#(\d+)$/.exec(name)?.[1];
    if (code === undefined && decimal === undefined) fail();
    const point = code === undefined ? Number(decimal) : Number.parseInt(code, 16);
    if (!xmlChar(point)) fail();
    return String.fromCodePoint(point);
  });
}

/** A character XML allows: tab, LF, CR, and the rest from U+0020 without surrogates, U+FFFE and U+FFFF. */
function xmlChar(point: number): boolean {
  return (
    point === 0x9 ||
    point === 0xa ||
    point === 0xd ||
    (point >= 0x20 && point <= 0xd7ff) ||
    (point >= 0xe000 && point <= 0xfffd) ||
    (point >= 0x10000 && point <= 0x10ffff)
  );
}

/** True for text that is only XML whitespace. */
function blank(text: string): boolean {
  return /^[ \t\r\n]*$/.test(text);
}

/** The element children of an element that holds only elements and whitespace. */
function elements(element: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  for (const child of element.children) {
    if (typeof child !== "string") found.push(child);
    else if (!blank(child)) fail();
  }
  return found;
}

/** The text of an element that holds only text. */
function textOf(element: XmlElement): string {
  return element.children.map((child) => (typeof child === "string" ? child : fail())).join("");
}

function xmlRoot(source: string): Map<string, string | null> | undefined {
  let top = parseXml(source);
  if (top.name === "plist") {
    const [value, ...rest] = elements(top);
    if (!value || rest.length) fail();
    top = value;
  }
  if (top.name !== "dict") return undefined;
  const entries = elements(top);
  if (entries.length % 2) fail();
  const root = new Map<string, string | null>();
  for (let i = 0; i < entries.length; i += 2) {
    const key = entries[i] as XmlElement;
    const value = entries[i + 1] as XmlElement;
    if (key.name !== "key" || !VALUES.has(value.name)) fail();
    root.set(textOf(key), value.name === "string" ? textOf(value) : null);
  }
  return root;
}

/** A big-endian unsigned integer of `size` bytes (1 to 8) at `at`, within `end`. */
function uint(data: Buffer, at: number, size: number, end: number = data.length): number {
  if (size < 1 || size > 8 || at < 0 || at + size > end) fail();
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + (data[at + i] as number);
  if (!Number.isSafeInteger(value)) fail();
  return value;
}

/** The root dictionary of a binary plist (bplist00): its trailer, offset table and objects. */
function binaryRoot(data: Buffer): Map<string, string | null> | undefined {
  if (data.length < 8 + 1 + 32) fail();
  const trailer = data.length - 32;
  const offsetSize = data[trailer + 6] as number;
  const refSize = data[trailer + 7] as number;
  const count = uint(data, trailer + 8, 8);
  const top = uint(data, trailer + 16, 8);
  const table = uint(data, trailer + 24, 8);
  if (count < 1 || top >= count || table < 9 || table + count * offsetSize > trailer) fail();
  const offset = (index: number) => {
    if (index >= count) fail();
    const at = uint(data, table + index * offsetSize, offsetSize);
    if (at < 8 || at >= table) fail();
    return at;
  };
  /** The count in an object's marker, and where its content starts. */
  const length = (at: number): [number, number] => {
    const small = (data[at] as number) & 0x0f;
    if (small !== 0x0f) return [small, at + 1];
    const marker = uint(data, at + 1, 1, table);
    if (marker >> 4 !== 0x1) fail();
    const size = 1 << (marker & 0x0f);
    return [uint(data, at + 2, size, table), at + 2 + size];
  };
  const string = (index: number): string | null => {
    const at = offset(index);
    const type = (data[at] as number) >> 4;
    if (type !== 0x5 && type !== 0x6) return null;
    const [n, start] = length(at);
    const bytes = type === 0x5 ? n : n * 2;
    if (start + bytes > table) fail();
    const content = data.subarray(start, start + bytes);
    return type === 0x5 ? content.toString("latin1") : swap16(content).toString("utf16le");
  };
  const at = offset(top);
  if ((data[at] as number) >> 4 !== 0xd) return undefined;
  const [n, start] = length(at);
  if (start + 2 * n * refSize > table) fail();
  const root = new Map<string, string | null>();
  for (let i = 0; i < n; i++) {
    const key = string(uint(data, start + i * refSize, refSize, table));
    if (key === null) fail();
    root.set(key, string(uint(data, start + (n + i) * refSize, refSize, table)));
  }
  return root;
}
