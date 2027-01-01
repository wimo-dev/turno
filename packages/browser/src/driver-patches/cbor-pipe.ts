import { constants } from "node:buffer";
import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { versionFromFolders } from "../browsers.js";
import type * as CdpCbor from "../cdp-cbor.js";
import { type DriverPatch, marker } from "./format.js";

/**
 * The DevTools protocol over the launch pipe in Chrome's own CBOR form (--remote-debugging-pipe=cbor)
 * instead of JSON, which Chrome converts to CBOR and back for every message. One patch, applied
 * whole or not at all: the launch argument and the pipe's framing (send, and read) change together.
 *
 * Only Google Chrome, Chrome for Testing and Chromium launched over the pipe take it, from the
 * first major turno checked it with, decided from the executable's version before launch. Any
 * other browser, an older Chrome, a version that cannot be read, or attach mode (which connects
 * over a WebSocket) keeps JSON, and a launch that keeps JSON with the setting on writes one line
 * saying why. A browser that does not answer in CBOR ends the launch with one line naming the
 * setting; there is no second try over JSON.
 *
 * The codec and the Info.plist reader load only when a launch needs them, so a server with the
 * setting off loads neither (test/cbor-pipe-entry.test.ts).
 */

const ID = "cbor-pipe";
const SETTING = "--cbor-pipe";

/** The oldest Chrome major the CBOR pipe was checked with (test/cbor-pipe-chrome.test.ts). */
export const CBOR_PIPE_MIN_MAJOR = 159;

/** Where the patched driver finds what it needs from turno-browser, while the patch is on. */
const RUNTIME = "turno-browser.cbor-pipe";

/** The browser at a path, as its executable says: its product name and major version. */
export interface BrowserBuild {
  name: string;
  major: number;
}

const NAMES = ["Google Chrome for Testing", "Google Chrome", "Chromium"] as const;

/**
 * The product name of a macOS app by its bundle identifier, the name `--version` prints elsewhere:
 * Google Chrome's Info.plist gives "Chrome" as its CFBundleName.
 */
const MAC_BUNDLES: Readonly<Record<string, string>> = {
  "com.google.chrome": "Google Chrome",
  "com.google.chrome.beta": "Google Chrome",
  "com.google.chrome.dev": "Google Chrome",
  "com.google.chrome.canary": "Google Chrome",
  "com.google.chrome.for.testing": "Google Chrome for Testing",
  "org.chromium.chromium": "Chromium",
};

/** How long the browser gets to print its version before the launch goes on over JSON. */
const VERSION_DEADLINE_MS = 5000;

/**
 * The largest message the pipe reads. Over JSON the driver makes each message a string, so it
 * cannot read one longer than the longest string either; CBOR is smaller than the same JSON.
 */
const MAX_FRAME = constants.MAX_STRING_LENGTH;

/**
 * What `path --version` prints, or undefined when it fails or has not exited and printed within
 * `ms`. The deadline does not depend on the child: at it the child is killed with SIGKILL and
 * its output is closed, whatever it does with signals or with that output.
 */
export function versionOutput(path: string, ms: number = VERSION_DEADLINE_MS): Promise<string | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess | undefined;
    let out = "";
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (value: string | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      child?.stdout?.destroy();
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve(value);
    };
    const deadline = setTimeout(() => finish(undefined), ms);
    try {
      child = spawn(path, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      finish(undefined);
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
      if (out.length > 4096) finish(undefined);
    });
    child.stdout?.on("end", () => {
      if (child?.exitCode === 0) finish(out);
    });
    child.on("error", () => finish(undefined));
    child.on("exit", (code) => {
      if (code !== 0) return finish(undefined);
      if (child?.stdout?.readableEnded) return finish(out);
      // Something it started may hold its output open; what it printed has arrived by then.
      grace = setTimeout(() => finish(out), 250);
    });
  });
}

/**
 * The product name and version of the browser at `path`: the app's Info.plist on macOS, the
 * version folder next to the executable on Windows (named by the executable's folders), and
 * `--version` elsewhere.
 */
export async function browserBuild(
  path: string,
  platform: NodeJS.Platform = process.platform,
  ms: number = VERSION_DEADLINE_MS,
): Promise<BrowserBuild | undefined> {
  let name: string | undefined;
  let version: string | undefined;
  if (platform === "win32") {
    if (basename(path).toLowerCase() !== "chrome.exe") return undefined;
    const folders = path.toLowerCase().replace(/\//g, "\\");
    name = folders.includes("\\chromium\\")
      ? "Chromium"
      : folders.includes("\\google\\chrome for testing\\") || folders.includes("\\chrome-win64\\")
        ? "Google Chrome for Testing"
        : folders.includes("\\google\\chrome\\")
          ? "Google Chrome"
          : undefined;
    version = versionFromFolders(readdirSync(dirname(path)));
  } else if (platform === "darwin" && isPlist(join(dirname(dirname(path)), "Info.plist"))) {
    // Only the root dictionary's own keys count, as macOS reads them.
    const { plistRoot } = await import("../plist.js");
    const root = plistRoot(readFileSync(join(dirname(dirname(path)), "Info.plist")));
    const field = (key: string) => xmlTrim(root?.get(key)) || undefined;
    const id = field("CFBundleIdentifier");
    const bundleName = field("CFBundleName");
    // An app with an identifier is named by it alone; one turno does not know keeps its own name,
    // with the identifier, so it never passes for Chrome. An identifier that is not a string, or
    // is empty, names nothing. CFBundleName names an app whose root has no identifier.
    const known = id && Object.hasOwn(MAC_BUNDLES, id.toLowerCase()) ? MAC_BUNDLES[id.toLowerCase()] : undefined;
    name = root?.has("CFBundleIdentifier") ? id && (known ?? `${bundleName ?? id} (${id})`) : bundleName;
    version = field("CFBundleShortVersionString");
  } else {
    const out = (await versionOutput(path, ms))?.trim() ?? "";
    const match = /^(.*?)\s+(\d+\.\d+\.\d+\.\d+)/.exec(out);
    name = match?.[1];
    version = match?.[2];
  }
  const major = Number(version?.split(".")[0]);
  if (!name || !Number.isInteger(major)) return undefined;
  return { name, major };
}

/**
 * A plist string without the XML whitespace (space, tab, CR, LF) around it. Other characters stay:
 * an identifier that ends in a no-break space is not Chrome's.
 */
function xmlTrim(value: string | null | undefined): string | undefined {
  if (value == null) return undefined;
  const space = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\n";
  let start = 0;
  let end = value.length;
  while (start < end && space(value[start])) start++;
  while (end > start && space(value[end - 1])) end--;
  return value.slice(start, end);
}

/** An app's Info.plist: a regular file of a size a plist has. */
function isPlist(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size <= 1024 * 1024;
  } catch {
    return false;
  }
}

/** The pipe argument for a launch, and why it stays JSON when it does. */
export async function cborPipeChoice(
  executable: string | undefined,
  build: (path: string) => BrowserBuild | undefined | Promise<BrowserBuild | undefined> = browserBuild,
): Promise<{ argument: string; why?: string }> {
  const json = (why: string) => ({ argument: "--remote-debugging-pipe", why });
  if (!executable) return json("the browser's executable is not known before launch");
  let found: BrowserBuild | undefined;
  try {
    found = await build(executable);
  } catch {
    found = undefined;
  }
  if (!found) return json("the browser's name and version could not be read");
  if (!(NAMES as readonly string[]).includes(found.name)) return json(`${found.name} is not Chrome or Chromium`);
  if (found.major < CBOR_PIPE_MIN_MAJOR)
    return json(
      `${found.name} ${found.major} is older than ${CBOR_PIPE_MIN_MAJOR}, the first release it was checked with`,
    );
  return { argument: "--remote-debugging-pipe=cbor" };
}

/** What the patched driver calls; set when the patch is on, before the driver loads. */
interface CborPipeRuntime {
  argument(executable: string | undefined): Promise<string>;
  encode(message: object): Buffer;
  /** The size of the message that starts the buffer (7 bytes or more); throws for another header. */
  size(buffer: Buffer): number | undefined;
  /** The largest message size read; a larger one ends the pipe. */
  maxSize: number;
  decode(buffer: Buffer): unknown;
  /** The browser answered in something else than CBOR, or a message did not decode. */
  rejected(what: string): void;
}

let codec: typeof CdpCbor | undefined;

/**
 * Loads the codec, once per process. The runtime's argument() does it before it gives the CBOR
 * argument, so before any CBOR pipe exists.
 */
export async function loadCborPipeCodec(): Promise<void> {
  codec ??= await import("../cdp-cbor.js");
}

function loaded(): typeof CdpCbor {
  if (!codec) throw new Error("turno-browser: the CBOR pipe's codec is used before a launch loaded it");
  return codec;
}

function runtime(write: (line: string) => void): CborPipeRuntime {
  const builds = new Map<string, Promise<BrowserBuild | undefined>>();
  const cached = (path: string) => {
    if (!builds.has(path)) builds.set(path, browserBuild(path));
    return builds.get(path);
  };
  return {
    async argument(executable) {
      const choice = await cborPipeChoice(executable, cached);
      if (choice.why)
        write(
          `turno-browser: the CBOR pipe is on (${SETTING} on), but ${choice.why}, so this browser runs over JSON\n`,
        );
      else await loadCborPipeCodec();
      return choice.argument;
    },
    encode: (message) => loaded().encodeCdpCbor(message),
    size: (buffer) => loaded().cdpCborSize(buffer),
    maxSize: MAX_FRAME,
    decode: (buffer) => loaded().decodeCdpCbor(buffer),
    rejected(what) {
      write(
        `turno-browser: the browser ${what} over the CBOR pipe, so the connection to the browser ends; turn it off with ${SETTING} off\n`,
      );
    },
  };
}

/** Makes the runtime available to the patched driver. */
export function installCborPipeRuntime(write: (line: string) => void = (line) => process.stderr.write(line)): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for(RUNTIME)] = runtime(write);
}

const ARGUMENT = `        chromeArguments.push(\`--user-data-dir=\${userDataDir}\`);
        chromeArguments.push("--remote-debugging-pipe");`;

const TRANSPORT = "            transport = new PipeTransport2(stdio[3], stdio[4]);";

const CONSTRUCTOR = `      constructor(pipeWrite, pipeRead) {
        this._pendingBuffers = [];`;

const SEND = `        this._pipeWrite.write(JSON.stringify(message));
        this._pipeWrite.write("\\0");`;

const DISPATCH = `      close() {
        throw new Error("unimplemented");
      }
      _dispatch(buffer) {
`;

const runtimeExpression = `globalThis[Symbol.for(${JSON.stringify(RUNTIME)})]`;

export const CBOR_PIPE: DriverPatch = {
  id: ID,
  setting: SETTING,
  reason:
    "Over a JSON pipe Chrome converts every protocol message to CBOR and back; this sends and reads CBOR on the launch pipe instead.",
  prepare: () => installCborPipeRuntime(),
  edits: [
    {
      // The executable is found as the launch finds it (_prepareToLaunch); a failure keeps JSON.
      anchor: ARGUMENT,
      replacement: `        chromeArguments.push(\`--user-data-dir=\${userDataDir}\`);
        ${marker(ID)}
        let turnoExecutable;
        try {
          turnoExecutable = (await this.resolveExecutablePath(options)) || registry.findExecutable(this.getExecutableName(options))?.executablePath(this.attribution.playwright.options.sdkLanguage);
        } catch (e) {
          turnoExecutable = void 0;
        }
        const turnoRuntime = ${runtimeExpression};
        chromeArguments.push(turnoRuntime ? await turnoRuntime.argument(turnoExecutable) : "--remote-debugging-pipe");`,
    },
    {
      anchor: TRANSPORT,
      replacement: `            ${marker(ID)}
            transport = new PipeTransport2(stdio[3], stdio[4], prepared.browserArguments.includes("--remote-debugging-pipe=cbor"));`,
    },
    {
      anchor: CONSTRUCTOR,
      replacement: `      constructor(pipeWrite, pipeRead, turnoCbor) {
        ${marker(ID)}
        this._turnoCbor = turnoCbor ? ${runtimeExpression} : void 0;
        this._turnoLength = 0;
        this._pendingBuffers = [];`,
    },
    {
      anchor: SEND,
      replacement: `        ${marker(ID)}
        if (this._turnoCbor) {
          this._pipeWrite.write(this._turnoCbor.encode(message));
          return;
        }
        this._pipeWrite.write(JSON.stringify(message));
        this._pipeWrite.write("\\0");`,
    },
    {
      // Messages are CBOR envelopes with their own length and no separator. Anything else from
      // the browser ends the pipe: the launch, or the session, then fails as a closed pipe does.
      anchor: DISPATCH,
      replacement: `      close() {
        throw new Error("unimplemented");
      }
      ${marker(ID)}
      _turnoDispatch(buffer) {
        this._pendingBuffers.push(buffer);
        this._turnoLength += buffer.length;
        while (this._turnoLength >= 7) {
          let head = this._pendingBuffers[0];
          if (head.length < 7)
            this._pendingBuffers = [head = Buffer.concat(this._pendingBuffers, this._turnoLength)];
          let size;
          try {
            size = this._turnoCbor.size(head);
          } catch (e) {
            return this._turnoReject("answered in something else than CBOR");
          }
          if (size > this._turnoCbor.maxSize)
            return this._turnoReject("sent a message larger than turno-browser reads");
          if (this._turnoLength < size)
            return;
          let all;
          let message;
          try {
            all = this._pendingBuffers.length === 1 ? head : Buffer.concat(this._pendingBuffers, this._turnoLength);
            message = this._turnoCbor.decode(all.subarray(0, size));
          } catch (e) {
            return this._turnoReject("sent a message that does not decode");
          }
          setImmediate(() => {
            if (this.onmessage)
              this.onmessage.call(null, message);
          });
          const rest = all.subarray(size);
          this._pendingBuffers = rest.length ? [rest] : [];
          this._turnoLength = rest.length;
        }
      }
      _turnoReject(what) {
        if (this._closed)
          return;
        this._turnoCbor.rejected(what);
        this._closed = true;
        this._pendingBuffers = [];
        this._turnoLength = 0;
        this._pipeRead.removeAllListeners("data");
        this._pipeRead.destroy();
        this._pipeWrite.destroy();
      }
      _dispatch(buffer) {
        if (this._turnoCbor)
          return this._turnoDispatch(buffer);
`,
    },
  ],
};
