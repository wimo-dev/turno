import type { Headline, Lang, SectionCopy } from "../landing/copy";
import type { ChapterCommand } from "../landing/chapters/section";

/*
 * The words of the turno-browser page (/browser), in English and Spanish, and every command it
 * shows. Commands and the lines a tool prints are the same in both languages, so they live in
 * CMD and PRINTS: check each against `turno-browser --help` and the package's source before the
 * page ships.
 */

/** Every command on the page, as typed. */
export const CMD = {
  install: "npm install --global turno-browser",
  init: "turno-browser init",
  add: "turno-browser add school",
  login: "turno-browser login school",
  set: "turno-browser set school --tabs-max 12 --tabs-park 10m",
  vaultAdd: "turno-browser vault add school campus --url https://campus.example.edu/login --totp",
  /** The same command as it reads under the picture, where the whole line does not fit. */
  vaultAddShort: "turno-browser vault add school campus ...",
  passkeyAdd: "turno-browser vault passkey add school campus",
  passkeyExport: "turno-browser vault passkey export school campus --all --format bitwarden --to campus-passkeys.json",
  teach: "turno-browser teach school --name submit-timesheet --url https://campus.example.edu/timesheet",
  /** The same command as it reads under the picture. */
  teachShort: "turno-browser teach school --name submit-timesheet ...",
  replay: "turno-browser replay school submit-timesheet",
  export: "turno-browser export school --out school.session",
  live: "turno-browser live school",
  setup: "turno-browser setup claude-code",
  doSnapshot: "turno-browser do school snapshot",
  show: "turno-browser show school",
  cursor: "turno-browser set school --cursor on",
  locale: "turno-browser set school --locale es-MX",
  settle: "turno-browser set school --settle 100ms",
  browser: "turno-browser set school --browser brave",
  reputation: "turno-browser reputation school",
  doctor: "turno-browser doctor",
  remove: "turno-browser remove school",
  captcha:
    "turno-browser set school --captcha-provider task-api --captcha-endpoint https://solver.example.com --captcha-key keychain:captcha-solver",
  humanize: "turno-browser set school --humanize off",
  readMode: "turno-browser set school --engine lightpanda",
  attach: "turno-browser set school --attach auto",
  camoufox: "turno-browser set school --engine camoufox",
  record: "turno-browser record school",
  proxy: "turno-browser set school --proxy user@proxy.example.com:8080",
  geolocation: "turno-browser set school --geolocation 48.86,2.35",
  extension: "turno-browser set school --extension /home/you/extensions/notes",
  pace: "turno-browser set school --pace 'campus.example.edu/search/*=6/1m'",
  lighter: "turno-browser set school --block-trackers true --block-types image,media --cache",
  policy: "turno-browser set shop --policy-file shop-policy.json",
  consent: "turno-browser set school --consent full",
  withTurnoInstall: "npm install --global turno-cli turno-browser",
  withTurnoAdd: "turno identity add browser:school",
  withTurnoServe: "turno browser serve school",
} as const;

/** The tools an agent calls, by their MCP names. */
export const TOOL = {
  navigate: "browser_navigate",
  tabs: "browser_tabs",
  login: "browser_login",
  passkeyRegister: "browser_passkey_register",
  requestHuman: "browser_request_human",
  click: "browser_click",
  replay: "browser_replay",
  read: "browser_read",
  batch: "browser_batch",
  storageState: "browser_storage_state",
  close: "browser_close",
  savePage: "browser_save_page",
  routeRewrite: "browser_route_rewrite",
} as const;

/** Where an identity lives on disk, and the site the examples sign in to. */
export const IDENTITY_PATH = "~/.local/share/turno/browser/identities/school";
export const SITE = "campus.example.edu";

/** The label a passkey gets when nobody names it: `turno <identity>@<machine>`. */
export const PASSKEY_LABEL = "turno school@laptop";

/**
 * What the commands and tools print, word for word. Where the page shows only the start of a
 * longer output, the cut is marked with "…" and nothing before it is changed (line breaks of
 * the terminal read as spaces).
 */
export const PRINTS = {
  added: `identity "school" ready at ${IDENTITY_PATH}`,
  next: "Next: turno-browser login school …",
  saved: `Saved. Sites you opened: ${SITE}. The agent starts with the same cookies on them.`,
  opening: `Opening Chrome for identity "school". Sign in to your sites, then close the window to save the session.`,
  capped:
    "closed the least recently used tab (https://docs.example.com/guide): more than 8 were open; tab numbers changed, list them again before selecting one",
  parked: "parked a tab unused for 5 minutes on about:blank (https://docs.example.com/api); using it again loads that page",
  closed: "closed a tab unused for 15 minutes (https://docs.example.com/api)",
  filled: `Filled the username, password and one-time code of "campus" from the vault of identity "school" on https://${SITE}. The values are hidden as [vault: ...] in every result.`,
  submitted: "Submitted the form (this identity submits sign-ins itself). Check the page below for the result.",
  passkeySignedIn: `Signed in with the stored passkey "${PASSKEY_LABEL}" of "campus" from the vault of identity "school"; the tab is on https://${SITE} now. Check the page below for the result.`,
} as const;

/** What the reader pastes into a coding agent so it sets turno-browser up for them. */
const PROMPT = {
  en: "Set up turno-browser for me. Run `npm install --global turno-browser`. Ask me what to call the identity, then run `turno-browser init --identity <name> --agent <agent> --yes` with your own agent name (for example claude-code): it creates the identity and registers it with you. In your session it skips the sign-in, so tell me to run `turno-browser login <name>` myself: I sign in by hand. The docs are at https://turno.wimo.dev/llms.txt.",
  es: "Configura turno-browser por mí. Corre `npm install --global turno-browser`. Pregúntame cómo llamar a la identidad, luego corre `turno-browser init --identity <nombre> --agent <agente> --yes` con el nombre de tu agente (por ejemplo claude-code): crea la identidad y la registra contigo. En tu sesión se salta el inicio de sesión, así que dime que corra yo mismo `turno-browser login <nombre>`: inicio sesión a mano. La documentación está en https://turno.wimo.dev/llms.txt.",
} as const;

export const CHAPTER_IDS = ["identities", "vault", "control", "tabs", "replay"] as const;
export type ChapterId = (typeof CHAPTER_IDS)[number];

/** A chapter of this page: the home page's section, with commands that say how each is entered. */
export interface BrowserChapter extends SectionCopy {
  commands: ChapterCommand[];
}

/** The groups of the catalog, in the order the page shows them. */
export const BOX_GROUP_IDS = ["see", "tokens", "accounts", "browser", "move"] as const;
export type BoxGroupId = (typeof BOX_GROUP_IDS)[number];

/** The cards of the catalog, each with its picture, by id. */
export const BOX_IDS = [
  "cursor",
  "live",
  "notify",
  "spanish",
  "snapshot",
  "batch",
  "wait",
  "act",
  "captcha",
  "sharing",
  "storage",
  "passkeys",
  "policy",
  "consent",
  "health",
  "pace",
  "leaves",
  "browsers",
  "attach",
  "read",
  "camoufox",
  "network",
  "geolocation",
  "extensions",
  "lighter",
  "humanize",
  "export",
  "shell",
  "checks",
  "capture",
  "rewrite",
  "record",
  "remove",
] as const;
export type BoxId = (typeof BOX_IDS)[number];

interface More {
  text: string;
  href: string;
}

export interface Feature {
  title: string;
  text: string;
  /** The command or tool that goes with it, when one does. */
  run?: string;
  more: More;
}

/** A card of the catalog. */
export interface BoxItem extends Feature {
  id: BoxId;
  /** The few words the card's picture shows, when it shows any. */
  words?: string[];
}

export interface BoxGroup {
  id: BoxGroupId;
  /** The group's short mono label: what you get. */
  label: string;
  items: BoxItem[];
}

/** One measured number of the proof band: before and after, what was compared, and when. */
export interface Measure {
  before: string;
  after: string;
  unit: string;
  what: string;
  when: string;
  more: More;
}

/** The screenshots of the showcase. Files and sizes are the same in both languages. */
export const SHOT_IDS = ["live", "side", "teach"] as const;
export type ShotId = (typeof SHOT_IDS)[number];

export const SHOTS: Record<ShotId, { src: string; dark?: string; width: number; height: number }> = {
  live: { src: "/browser-live-view-panel.png", dark: "/browser-live-view-panel-dark.png", width: 1512, height: 754 },
  side: { src: "/browser-side-panel.png", dark: "/browser-side-panel-dark.png", width: 370, height: 812 },
  teach: { src: "/browser-teach-review.png", width: 370, height: 620 },
};

export interface ShotCopy {
  alt: string;
  /** The text of the dark screenshot, which shows another moment. */
  altDark?: string;
  caption: string;
}

export interface Path {
  title: string;
  text: string;
  commands: { run: string; note: string }[];
  /** The agents it sets itself up for, as chips. */
  clients?: { label: string; items: string[] };
  more?: More;
  also?: More;
}

export interface BrowserCopy {
  hero: {
    eyebrow: string;
    headline: Headline;
    /** The second sentence of the line, under the headline. */
    hook: string;
    lead: string;
    docs: string;
    figure: string;
    /** A prompt the reader pastes into their coding agent, and the button that copies it. */
    prompt: { label: string; copied: string; text: string };
    /** The second site of the hero's picture, and its page. */
    later: string;
  };
  facts: { title: string; text: string }[];
  measured: { label: string; headline: Headline; lead: string; items: Measure[] };
  pains: { title: string; items: { text: string; to: ChapterId }[] };
  chapters: Record<ChapterId, BrowserChapter>;
  pictures: {
    list: string;
    identities: {
      figure: string;
      you: string;
      agent: string;
      onDisk: string;
      none: string;
      notYet: string;
      byHand: string;
      signedIn: string;
      kept: string;
      arrived: string;
      page: string;
    };
    tabs: {
      figure: string;
      cap: string;
      current: string;
      running: string;
      parked: string;
      later5: string;
      later15: string;
      chromeClosed: string;
      onDisk: string;
      again: string;
      written: string;
      idle: string;
    };
    vault: {
      figure: string;
      keychain: string;
      page: string;
      model: string;
      nothing: string;
      hidden: string;
      username: string;
      password: string;
      code: string;
      stored: string;
      signIn: string;
      notPart: string;
      passkey: string;
      security: string;
      addPasskey: string;
      withPasskey: string;
      passkeyStored: string;
    };
    control: {
      figure: string;
      panel: string;
      now: string;
      /** The agent's steps as the side panel lists them. */
      steps: string[];
      instruction: string;
      done: string;
      pay: string;
      you: string;
      yours: string;
      controls: string;
      /** What came of each step, under the picture. */
      results: string[];
    };
    replay: {
      figure: string;
      flow: string;
      /** The flow's steps as the side panel lists them. */
      steps: string[];
      recorded: string;
      taught: string;
      /** The chip on a step whose typed text is asked at each run. */
      param: string;
      same: string;
      changed: string;
      /** What came of each step, under the picture. */
      results: string[];
    };
  };
  watch: { label: string; headline: Headline; lead: string; shots: Record<ShotId, ShotCopy>; more: More[] };
  box: { label: string; headline: Headline; lead: string; more: More; groups: BoxGroup[] };
  layers: {
    label: string;
    headline: Headline;
    lead: string;
    figure: string;
    rows: { name: string; items: string[] }[];
    beside: string;
    more: More;
  };
  setup: { label: string; headline: Headline; alone: Path; withTurno: Path };
  use: { label: string; text: string; more: More };
  start: { label: string; headline: Headline; text: string; docs: string; home: string };
}

/** The docs of turno-browser: one page per subject. */
const DOCS = "/docs/browser";

const en: BrowserCopy = {
  hero: {
    eyebrow: "turno-browser · Open source · Apache-2.0 · macOS, Linux and Windows",
    headline: ["A browser your agents use with ", "your accounts", "."],
    hook: "It signs in with your passwords, codes and passkeys without showing them to the model, and leaves the clicks that matter to you.",
    lead: "An MCP server for Claude Code, Codex, Cursor, Copilot CLI and Gemini CLI, on your machine. It drives the Chrome, Brave or Edge you already have, with one signed-in profile per identity, and comes with a vault, the steps it hands to you and flows it can run again.",
    docs: "Read the docs",
    figure: "A Chrome window of the identity school: signed in, with two pages running and three parked, and a password field whose value is hidden.",
    prompt: {
      label: "Copy a prompt for your agent",
      copied: "Copied. Paste it into your agent.",
      text: PROMPT.en,
    },
    later: "library.example.org",
  },
  facts: [
    { title: "Over 70 tools from the first run", text: "Pages, forms, tabs, storage, the vault and flows, listed as soon as your agent connects." },
    { title: "On your machine", text: "No cloud browser, no telemetry and no bill per hour." },
    { title: "No account, no API key", text: "It drives the Chrome, Brave or Edge you already have." },
    { title: "Free and open source", text: "Apache-2.0, on macOS, Linux and Windows." },
  ],
  measured: {
    label: "measured, with the method public",
    headline: ["Numbers you can ", "check", "."],
    lead: "Each one compares the same task two ways, on the date shown. The docs say how each was measured, with the result file where there is one.",
    items: [
      {
        before: "875",
        after: "385",
        unit: "MB",
        what: "Chrome's memory in a five-tab session: about 875 MB with the defaults, about 385 MB in low-resource mode while the agent works.",
        when: "Measured 2026-11-30",
        more: { text: "How the memory was measured", href: `${DOCS}/tabs#what-it-saves` },
      },
      {
        before: "12,238",
        after: "3,786",
        unit: "tokens",
        what: "One snapshot of the Hacker News front page, whole and compact. Every element the agent can act on kept its ref.",
        when: "Measured 2026-11-25",
        more: { text: "How the snapshots were measured", href: `${DOCS}/actions#snapshots` },
      },
      {
        before: "16,969",
        after: "13,676",
        unit: "ms",
        what: "The eleven tasks of the evaluation suite with 0.19.0 and with 0.20.0, median of three rounds. Every task passed with both, and a call that only reads takes about as long as before.",
        when: "Measured 2026-12-19",
        more: { text: "The run, task by task", href: "/docs/benchmarks#turno-browser-0200-against-0190" },
      },
      {
        before: "3",
        after: "0",
        unit: "wrong clicks",
        what: "A flow replayed on five changed versions of a form: 3 clicks on the wrong element in 45 steps before each step checked its element, none after. A step whose element changed is refused.",
        when: "Measured 2026-11-30",
        more: { text: "How the replays were measured", href: `${DOCS}/flows#the-element-must-be-the-same-one` },
      },
    ],
  },
  pains: {
    title: "Start from your problem",
    items: [
      { text: "My agent opens a browser that is not signed in", to: "identities" },
      { text: "I do not want a model to see my passwords", to: "vault" },
      { text: "I want to make the clicks that pay or send myself", to: "control" },
      { text: "A browser left open eats my machine", to: "tabs" },
      { text: "My agent works the same page out every time", to: "replay" },
    ],
  },
  chapters: {
    identities: {
      tab: "identities",
      label: "one profile per identity",
      headline: ["Signed in ", "before the agent arrives", "."],
      lead: "Each identity is a real Chrome profile on your machine. You sign in by hand once and the cookies stay there. The agent opens that same browser afterwards and starts where you left off.",
      commands: [
        { prompt: "$", run: CMD.add, note: "A new identity with its own persistent Chrome profile." },
        { prompt: "$", run: CMD.login, note: "Opens its Chrome. Sign in by hand once, then close the window." },
        { prompt: "tool", run: TOOL.navigate, note: "The agent opens the site in that profile, already signed in.", copyable: false },
      ],
      aside: "The profile holds live cookies. Treat its folder as credentials.",
      more: { text: "Identities and settings", href: `${DOCS}/identities` },
      rest: "no identity yet",
    },
    vault: {
      tab: "vault",
      label: "passwords and passkeys stay out of the model",
      headline: ["The model ", "never sees", " your passwords."],
      lead: "An identity keeps a username, a password, a one-time code secret and passkeys per site, in your system keychain. The agent asks to sign in by the site's name. The tool fills the form or answers the passkey request, only on that site's own addresses, and hides every value from the results that follow.",
      commands: [
        { prompt: "$", run: CMD.vaultAdd, note: "The password and the one-time secret are asked with hidden prompts." },
        {
          prompt: "tool",
          run: TOOL.login,
          note: "The agent names the site. The tool fills the username, the password and the current code, then submits the form.",
          copyable: false,
        },
        {
          prompt: "$",
          run: CMD.passkeyAdd,
          note: "Opens the identity's Chrome on the site. Add a passkey on its security page and the vault keeps it. The agent can add one itself with browser_passkey_register.",
        },
        {
          prompt: "tool",
          run: `${TOOL.login} { method: "passkey" }`,
          note: "The tool signs in with the stored passkey. The result names the passkey by its label and never carries a key.",
          copyable: false,
        },
      ],
      aside: "A password or a one-time code you type yourself stays out too: a snapshot shows [sensitive field]. A page that asks for a passkey the vault does not hold hands you the browser, for Touch ID, your phone or a security key.",
      more: { text: "Vault and passkeys", href: `${DOCS}/vault` },
      rest: "nothing stored yet",
    },
    control: {
      tab: "control",
      label: "a person in the loop",
      headline: ["The steps that are yours ", "stay yours", "."],
      lead: "The agent works in a window you can watch, its steps listed next to the page. When it reaches a step only you can do, it hands you the browser. When a click would pay, send, publish or delete, it stops and the click is yours. And you can take the controls whenever you want.",
      commands: [
        {
          prompt: "…",
          run: "every step, next to the page",
          note: "Chrome's side panel in the agent's own window shows the step it runs now and the ones before it, with Pause and Hand back. Nothing to open.",
          copyable: false,
        },
        {
          prompt: "tool",
          run: TOOL.requestHuman,
          note: "A password, a captcha or a second factor: the tab comes to the front with the instruction and a Done button, and your system shows a notification. The agent learns that you finished, never what you typed.",
          copyable: false,
        },
        {
          prompt: "tool",
          run: TOOL.click,
          note: "A click that would place an order, pay, send a message or money, publish or confirm a deletion is not made. The agent asks you, and the banner says what the click does, from the page.",
          copyable: false,
        },
        {
          prompt: "$",
          run: CMD.live,
          note: "Opens the live view next to the agent's window. Click or type there, or in the agent's own window, and the agent waits. The browser goes back to it 5 seconds after your last input, and it is told what changed.",
        },
      ],
      aside: "Steps on the way, like Add to cart or Continue to payment, never count as the last click. On the fixtures in turno's tests, all 21 acts in English and Spanish are caught, and none of 24 harmless clicks that share their words is stopped. With consent, which only you turn on from your own terminal, the agent makes the last click itself on your own accounts.",
      more: { text: "Live view and take-over", href: `${DOCS}/live-view` },
      rest: "the agent at work",
    },
    tabs: {
      tab: "tabs",
      label: "a browser that cleans up",
      headline: ["Left open for hours, it ", "stays light", "."],
      lead: "An agent that browses for an hour leaves dozens of pages behind. turno-browser caps them, parks the ones nobody uses and closes Chrome when no agent is calling it. The next call opens it again with the same profile.",
      commands: [
        { prompt: "tool", run: TOOL.tabs, note: "The agent opens a ninth page. The least recently used one closes, never its current tab.", copyable: false },
        { prompt: "…", run: "5 minutes unused", note: "A page nobody uses goes to a blank page and stops running. It loads again when the agent needs it.", copyable: false },
        { prompt: "…", run: "15 minutes without a call", note: "Chrome closes. The next call opens it again, with the same profile and cookies.", copyable: false },
        { prompt: "$", run: CMD.set, note: "Every limit is a setting of the identity." },
      ],
      aside: "By default: 8 pages, parked after 5 minutes, closed after 15. When the system reports memory pressure as Chrome starts, low-resource mode turns on by itself: 2 pages, parked after 2 minutes, Chrome closed after 5 idle minutes and the back/forward cache off. A five-tab session went from about 875 MB to about 385 MB while the agent worked (2026-11-30).",
      more: { text: "Tabs and lifecycle", href: `${DOCS}/tabs#tabs` },
      rest: "eight pages open",
    },
    replay: {
      tab: "replay",
      label: "flows, teach mode and replay",
      headline: ["Show it once, ", "run it again", "."],
      lead: "Every session the agent runs is saved as a flow, and you can teach one by doing the task once in the identity's window. A replay runs the steps without working the page out, and each step checks that it acts on the same element it was recorded on.",
      commands: [
        {
          prompt: "…",
          run: "every session, saved as a flow",
          note: "The agent's actions on a site are written down as a flow it can run again, and the newest 20 flows are kept. A password or a one-time code is never saved.",
          copyable: false,
        },
        {
          prompt: "$",
          run: CMD.teach,
          note: "You do the task once in the identity's window and each step is written down. What you type becomes a parameter, a password field keeps no value, and a vault sign-in becomes one browser_login step.",
        },
        {
          prompt: "$",
          run: CMD.replay,
          note: "Runs the steps on the identity's Chrome without an agent and without working the page out. The agent runs the same flow with browser_replay.",
        },
        {
          prompt: "…",
          run: "the element changed",
          note: "Before a step runs, the element it found must match the recorded one: role, name, label, landmark and page. When it is another one, the replay stops instead of clicking, says what differs and returns a fresh snapshot.",
          copyable: false,
        },
      ],
      aside: "On five changed versions of a form, replays went from 3 wrong-element clicks in 45 steps to none (2026-11-30). A sensitive parameter is never a value on the command line: it comes from the keychain or a hidden prompt.",
      more: { text: "Flows and replay", href: `${DOCS}/flows#flows-record-and-replay` },
      rest: "no flow yet",
    },
  },
  pictures: {
    list: "Steps: choose one to run it in the picture",
    identities: {
      figure: "The Chrome profile of the identity school, first empty, then signed in by hand, then opened by an agent. Choose a step to run it here.",
      you: "you",
      agent: "agent",
      onDisk: "profile on disk",
      none: "no identity yet",
      notYet: "not signed in yet",
      byHand: "you sign in by hand",
      signedIn: "signed in",
      kept: "cookies kept",
      arrived: "the page opens signed in: the cookies were already in the profile",
      page: "My courses",
    },
    tabs: {
      figure: "The pages open in one identity's Chrome, and what happens to them over time. Choose a step to run it here.",
      cap: "at most",
      current: "the agent's tab",
      running: "running",
      parked: "parked",
      later5: "5 min later",
      later15: "15 min later",
      chromeClosed: "Chrome closed",
      onDisk: "profile and cookies on disk",
      again: "the next call opens Chrome again with the same profile, still signed in",
      written: "written to the identity's settings: at most 12 pages, parked after 10 minutes",
      idle: "15 minutes without a tool call: Chrome closes",
    },
    vault: {
      figure: "A sign-in page, the system keychain that holds its password, code and passkey, and what the model sees. Choose a step to run it here.",
      keychain: "system keychain",
      page: "the page",
      model: "what the model sees",
      nothing: "nothing yet",
      hidden: "hidden",
      username: "username",
      password: "password",
      code: "one-time code",
      stored: "kept in the system keychain, never as plain text",
      signIn: "Sign in",
      notPart: "The model is not part of this step.",
      passkey: "passkey",
      security: "Passkeys",
      addPasskey: "Add a passkey",
      withPasskey: "Sign in with a passkey",
      passkeyStored: "the vault keeps the passkey with its label; the key never reaches the agent",
    },
    control: {
      figure: "The agent's Chrome window with the side panel at its right: the agent at work, a step handed to you, a payment left for you to click, and the controls in your hands. Choose a step to run it here.",
      panel: "side panel",
      now: "now",
      steps: ["Open the fees page", "Choose the fall term", "Continue to payment"],
      instruction: "Type your password and press Sign in.",
      done: "Done",
      pay: "Pay $95.50",
      you: "you",
      yours: "the last click is yours",
      controls: "you have the controls",
      results: [
        "each step in the side panel, next to the page",
        "you pressed Done: the agent goes on, without what you typed",
        "not clicked: the agent asks you, and the banner says what the click does",
        "5 seconds after your last input the browser goes back to the agent, with what changed",
      ],
    },
    replay: {
      figure: "A flow's steps as the side panel lists them, then a replay that checks each element and stops on one that changed. Choose a step to run it here.",
      flow: "submit-timesheet",
      steps: ['browser_login { site: "campus" }', "Click Timesheet", "Type into Hours", "Click Submit"],
      recorded: "recorded",
      taught: "taught",
      param: "parameter",
      same: "same element",
      changed: "another element",
      results: [
        "the session's steps, saved as a flow",
        "4 steps written down; the sign-in is one browser_login step",
        "4 of 4 steps, each on its recorded element",
        'stopped before step 4: its name is "Delete timesheet", not "Submit"',
      ],
    },
  },
  watch: {
    label: "the real thing",
    headline: ["Watch it work. ", "Step in", " when you want."],
    lead: "Screenshots of turno-browser at work: the side panel in the agent's own Chrome window, the live view you open next to it, and the review of a task you taught.",
    shots: {
      live: {
        alt: "The live view with Balanced effects while the agent types into a checkout form: the field it types into, the agent's cursor, and its steps on the right",
        altDark:
          'The live view while the agent waits for the person: an amber band, a box on the Finish button, and the "Now" card that says it is your turn, with the "I am done" button',
        caption: "The live view: the agent's tab with each action drawn in its own color, the timeline of its steps, Pause and Hand back.",
      },
      side: {
        alt: 'The side panel while the agent signs in on a demo shop: the "Now" card says it types into the Username field (13 characters), with Pause and Hand back, and its steps below',
        altDark: 'The side panel in the dark theme while the agent waits for the person: an amber card asks them to type the password and sign in, with the "I am done" button',
        caption: "The side panel in the agent's own window: the step it runs now, the ones before it, and an amber card when it waits for you.",
      },
      teach: {
        alt: "The side panel's review of a taught sign-in: the Username field (13 characters typed, asked at each run with that value as default), the Password field marked as never kept, and a click on Login, each with a name to edit and a button to remove it, then Save flow and Discard",
        caption: "Teach mode's review: what you typed shows only as its length, and the password is never kept.",
      },
    },
    more: [
      { text: "The side panel", href: `${DOCS}/live-view#the-side-panel-in-the-agents-window` },
      { text: "The live view, and a recorded run", href: `${DOCS}/live-view#the-live-view` },
      { text: "Teach mode", href: `${DOCS}/teach-mode` },
    ],
  },
  box: {
    label: "everything in the box",
    headline: ["Everything else ", "in the box", "."],
    lead: "Most of it works the moment it is installed. The rest is one command away, and that command is on its card. turno-browser show prints every value of an identity and where it came from.",
    more: { text: "What leaves your machine, and what never does", href: `${DOCS}/what-leaves-your-machine` },
    groups: [
      {
        id: "see",
        label: "see it and steer it",
        items: [
          {
            id: "cursor",
            title: "See where the agent is",
            text: "When you can see the browser, Chrome itself highlights the element the agent acts on and shows a ripple for each of its clicks, drawn above the page. `cursor: on` draws an arrow with the agent's name and a badge in the page instead.",
            run: CMD.cursor,
            more: { text: "The agent cursor", href: `${DOCS}/agent-cursor` },
          },
          {
            id: "live",
            title: "Watch it work, take the controls",
            text: "The side panel of the agent's own Chrome window lists its steps next to the page. `turno-browser live` opens the full view from another window: the agent's tab, each kind of action in its own color, and the timeline. Neither shows what the agent typed, only how many characters.",
            run: CMD.live,
            more: { text: "Live view", href: `${DOCS}/live-view` },
            words: ["follow the agent", "pause", "hand back"],
          },
          {
            id: "notify",
            title: "A notification when it needs you",
            text: "Your system tells you when the agent waits for you (a person step, a passkey, a captcha no solver answers) and when a long run ends, with nothing to install. The text goes through the same redaction as the agent's results.",
            more: { text: "Notifications", href: `${DOCS}/live-view#notifications` },
          },
          {
            id: "spanish",
            title: "In Spanish for a Spanish identity",
            text: "With a Spanish locale (`es`, `es-MX`, `es-419`), what a person sees in the browser is in Spanish: the live view, the banner and Done button of a person step, the agent cursor's badge and the page `login` opens. Tool results and the command line stay in English.",
            run: CMD.locale,
            more: { text: "Defaults", href: `${DOCS}/identities#defaults` },
          },
        ],
      },
      {
        id: "tokens",
        label: "less to read, fewer round trips",
        items: [
          {
            id: "snapshot",
            title: "Compact pages for the model",
            text: "Snapshots keep every element the agent can act on and the text a reader needs, and leave the rest out. A page still too long comes back as a table of contents that `browser_read` reads part by part, and an action that stays on the page answers with what changed: 262 tokens for opening the Code menu of a GitHub repository page, against 7,683 for the page.",
            run: TOOL.read,
            more: { text: "Snapshots", href: `${DOCS}/actions#snapshots` },
          },
          {
            id: "batch",
            title: "Twenty actions, one call",
            text: "`browser_batch` runs up to 20 actions in one call, each with an optional check of what the page must show after it. The first that fails stops the batch with a stable code, such as `ELEMENT_COVERED` naming the element in the way, and a snapshot of the page.",
            run: TOOL.batch,
            more: { text: "Actions", href: `${DOCS}/actions#actions` },
          },
          {
            id: "wait",
            title: "Steps that end when the page is done",
            text: "After a click, a key or typing, the wait ends once the page has answered its requests and drawn two quiet frames, never later than a cap you can lower. A part of the page that keeps changing on its own, such as a clock or a carousel, is left out of the wait once turno has seen it change again and again; wait for content a page adds later with `browser_wait_for`. The recording's screenshot and the flow's write happen after the result.",
            run: CMD.settle,
            more: { text: "Actions", href: `${DOCS}/actions#actions` },
          },
          {
            id: "act",
            title: "Actions in plain words",
            text: "`browser_act` carries out a short instruction on the current tab, `browser_extract` reads data off the page as JSON, and `browser_observe` proposes the calls without running them. No setup: the server takes the first that answers of your client's own model, an OpenAI or Anthropic key in the environment, and the Claude Code CLI or Codex you are signed in to.",
            run: CMD.show,
            more: { text: "Natural language actions", href: `${DOCS}/natural-language-and-captchas#natural-language-actions` },
            words: ["accept the cookie banner, then open the second result"],
          },
          {
            id: "captcha",
            title: "Captchas, solved or handed to you",
            text: "With a solver key, in identity.json or the environment, `browser_solve_captcha` finds a reCAPTCHA v2, hCaptcha, Turnstile or Friendly Captcha widget, sends its public site key and the page address to the solver service, and puts the token back in the page. Without one, the captcha goes to you.",
            run: CMD.captcha,
            more: { text: "Captcha solving", href: `${DOCS}/natural-language-and-captchas#captcha-solving` },
            words: ["your solver", "token"],
          },
        ],
      },
      {
        id: "accounts",
        label: "your accounts stay yours",
        items: [
          {
            id: "sharing",
            title: "Several agents, one browser",
            text: "Several agent sessions use one identity's Chrome at once when they reach the same server: turno's gateway, or `turno-browser do`. Each works in its own tabs, never in a tab another session holds, and `browser_close` closes only its own. `turno-browser tabs <id>` and `sessions <id>` show which session holds each tab. `turno-browser host set --max-browsers 4` caps the browsers running at once on the machine: a launch over it waits for a slot.",
            run: TOOL.close,
            more: { text: "Sharing a browser", href: `${DOCS}/sharing` },
            words: ["session"],
          },
          {
            id: "storage",
            title: "Cookies and storage, sessions masked",
            text: "The agent can read and set cookies, localStorage and sessionStorage, and save the storage state, while the values that keep you signed in read `[masked]`. A random-looking session value is hidden from every other result too, `document.cookie` included. A mask written back keeps the session.",
            run: TOOL.storageState,
            more: { text: "Cookies and stored tokens", href: `${DOCS}/vault#cookies-and-stored-tokens` },
          },
          {
            id: "passkeys",
            title: "Passkeys leave when you say so",
            text: "`vault passkey export` writes a site's passkeys for a password manager: Bitwarden's password-protected export, or KeePassXC `.passkey` files. Only you run it: no tool of the agent exports a passkey, and the command refuses to run in an agent session.",
            run: CMD.passkeyExport,
            more: { text: "Getting a passkey out", href: `${DOCS}/vault#getting-a-passkey-out` },
          },
          {
            id: "policy",
            title: "A policy no tool of the agent can change",
            text: "A policy lists the domains an identity's tabs may show, turns features off for good, and says whether sign-ins submit themselves and who adds passkeys. Only the command line writes it: no tool of the agent can change it.",
            run: CMD.policy,
            more: { text: "Identity policy", href: `${DOCS}/policy` },
          },
          {
            id: "consent",
            title: "Consent, on your own accounts",
            text: "`set <id> --consent full`, from your own terminal, lets the agent make the last click itself (buy, send, publish, delete) and type one-time codes. Vault values, cookies and tokens stay masked, and the agent still never types a password. The command is refused inside an agent session, and a policy can forbid it. Consent applies when the server starts, so restart one that is running.",
            run: CMD.consent,
            more: { text: "Consent", href: `${DOCS}/policy#consent` },
          },
          {
            id: "health",
            title: "Know when a session has expired",
            text: "A health check names a page that shows something only when signed in, and `login` finds one by itself. With a check you set, a missing proof makes tool calls ask you to sign in again. Every captcha, \"verify it's you\" or block the identity meets goes to a reputation log, with host names and never the page's content.",
            run: CMD.reputation,
            more: { text: "Session health", href: `${DOCS}/identities#session-health` },
          },
          {
            id: "pace",
            title: "A pace for your own sessions on a site",
            text: "`set <id> --pace <host/path>=<n>/<window>` and `--pace-default` write a pace to the identity. A navigation and the page's fetch and XHR requests are held until their slot, and the result says so under `### Pace`; a request whose slot is more than 60 s away is stopped with `PACE_LIMIT`. The requests the agent's own scripts send count too.",
            run: CMD.pace,
            more: { text: "A pace for your own sessions", href: `${DOCS}/network#a-pace-for-your-own-sessions-on-a-site` },
          },
          {
            id: "leaves",
            title: "What leaves your machine",
            text: "turno-browser has no account, no server of its own and no telemetry. Besides the sites you open, data leaves only through the features its docs page lists, such as a natural language action to the model that answers it, and vault credentials go only to the site they belong to.",
            more: { text: "What leaves your machine", href: `${DOCS}/what-leaves-your-machine` },
          },
        ],
      },
      {
        id: "browser",
        label: "the browser you want",
        items: [
          {
            id: "browsers",
            title: "Chrome, Brave or Edge",
            text: "An identity opens in Google Chrome unless you name Brave or Edge. On a machine with none of them, `turno-browser install-browser` downloads Chrome for Testing into your user cache, with no admin password.",
            run: CMD.browser,
            more: { text: "Choosing the browser", href: `${DOCS}/identities#choosing-the-browser` },
          },
          {
            id: "attach",
            title: "Attach to your own Chrome",
            text: "Connects to the Chrome you already have open instead of launching one, so the agent works in your real, signed-in browser. Chrome asks you to allow each connection.",
            run: CMD.attach,
            more: { text: "Attach", href: `${DOCS}/engines#attach-to-your-chrome` },
          },
          {
            id: "read",
            title: "Read mode",
            text: "Runs the identity on Lightpanda, a headless browser that builds the page without laying it out or drawing it, for reading pages fast and with little memory: after three test pages it held 80 MB against 1,160 MB for a headless Chrome (2026-11-30). You install Lightpanda; turno never downloads it.",
            run: CMD.readMode,
            more: { text: "Read mode", href: `${DOCS}/engines#read-mode-lightpanda` },
          },
          {
            id: "camoufox",
            title: "Camoufox",
            text: "Runs an identity on Camoufox, a Firefox build, with its own profile. You install it and keep it up to date.",
            run: CMD.camoufox,
            more: { text: "Camoufox", href: `${DOCS}/engines#camoufox` },
          },
          {
            id: "network",
            title: "A proxy per identity",
            text: "Sends an identity through its own HTTP or SOCKS proxy, and checks where the proxy exits (one request a day to GeoJS) against the identity's time zone and locale. `--proxy` sets it in one line: the password is asked for at a hidden prompt and kept in the secret store, never in identity.json. Without one, Chrome follows the system's proxy and `show` names it.",
            run: CMD.proxy,
            more: { text: "Network and user agent", href: `${DOCS}/network#network-and-user-agent` },
          },
          {
            id: "geolocation",
            title: "A geolocation per identity",
            text: "`--geolocation` sets where the identity's pages are told they are, for the sites `--permissions` lets ask, in the Chrome turno launches. `exit` takes the point from where the proxy exits and, with no proxy, denies the location to every site. Only you set it, from your own terminal, and a change applies the next time that Chrome opens.",
            run: CMD.geolocation,
            more: { text: "Geolocation", href: `${DOCS}/identities#geolocation` },
          },
          {
            id: "extensions",
            title: "Your own extensions",
            text: "An identity loads your own unpacked Manifest V3 extensions each time turno opens its Chrome for an agent. Only you add one, from your own terminal. An extension sees every page of the identity, the fields a sign-in fills included, so add only ones you trust. `show` and `doctor` name each extension and its version, and say when its folder changed since you added it. A policy can turn them off, and a session export never carries them.",
            run: CMD.extension,
            more: { text: "Your own extensions", href: `${DOCS}/identities#your-own-extensions` },
          },
          {
            id: "lighter",
            title: "Lighter pages",
            text: "Blocks the trackers, images, media or fonts you name, and keeps images, fonts, stylesheets and scripts on disk for that identity only.",
            run: CMD.lighter,
            more: { text: "Blocking and the cache", href: `${DOCS}/network#blocking-and-the-resource-cache` },
          },
          {
            id: "humanize",
            title: "Human-like input",
            text: "The pointer travels a curve to a point inside the target, the button stays down for a moment and text is typed key by key. By default the level follows the page: off on localhost and for reading, light to act, and full on sign-in, payment and support pages and on a site that challenged the identity.",
            run: CMD.humanize,
            more: { text: "Human-like input", href: `${DOCS}/actions#human-like-input` },
          },
        ],
      },
      {
        id: "move",
        label: "move it, script it, remove it",
        items: [
          {
            id: "export",
            title: "Take a session to another machine",
            text: "Cookies, site storage and the identity's settings in one file, encrypted with a passphrase you type. It expires after 7 days unless you choose up to 90. With `--with-vault` the file also carries the vault (usernames, passwords, one-time code secrets and passkeys), and only you can run it: an agent session is refused.",
            run: CMD.export,
            more: { text: "Moving a session", href: `${DOCS}/moving-a-session` },
          },
          {
            id: "shell",
            title: "Drive it from a shell",
            text: "`turno-browser do` runs one tool call from your terminal: open a page, read its tree, click a ref. `do <id> tools` lists the tools the identity's server offers, and `call <tool> --help` prints a tool's parameters.",
            run: CMD.doSnapshot,
            more: { text: "From the shell", href: `${DOCS}/actions#from-the-shell` },
          },
          {
            id: "checks",
            title: "doctor, status and show",
            text: "`doctor` checks the browsers, a test launch and every identity, and `--fix` clears stale locks. `status` shows each identity at a glance, and `show` prints every setting and default with where it came from.",
            run: CMD.doctor,
            more: { text: "Doctor", href: `${DOCS}/identities#doctor` },
          },
          {
            id: "capture",
            title: "The session's traffic and a page, kept",
            text: "`browser_capture` keeps a read-only record of the session's own traffic: the fetch, XHR and document requests of its tabs, across navigations, with credentials masked. With `bodies: true` it keeps text bodies too, and `get` shows one request's, masked. `browser_save_page` saves the tab's screenshot, its masked HTML and a PDF into one new folder in one call, and returns their paths; `do <id> save` does it from the shell.",
            run: TOOL.savePage,
            more: { text: "Saving a page", href: `${DOCS}/actions#saving-a-page` },
          },
          {
            id: "rewrite",
            title: "Rewrite a page's requests",
            text: "`browser_route_rewrite` sends the requests a pattern matches to another URL of the same site, sets or removes request headers, and edits a text POST body, inside Chrome. It never sets or removes `Cookie`, `Authorization`, `Proxy-Authorization` or `Host`, and a request in which turno finds a vault value goes on unchanged. A rule changes only its own session's requests, ends with the session, and `browser_route_list` shows what it changed.",
            run: TOOL.routeRewrite,
            more: { text: "Rewriting requests", href: `${DOCS}/network#rewriting-requests` },
          },
          {
            id: "record",
            title: "Recordings",
            text: "Every session's actions saved as a flow, and a screenshot after each action, under a 200MB cap and none of a page a vault sign-in or a secret went into, until it navigates.",
            run: CMD.record,
            more: { text: "Recordings", href: `${DOCS}/flows#recordings-and-traces` },
          },
          {
            id: "remove",
            title: "Set up by a script, removed cleanly",
            text: "`init` with `--identity`, `--agent`, `--yes` and `--json` sets an identity up without a question and prints one report of what it did. `remove` stops what runs, takes the identity out of each agent, deletes its vault credentials, profile, flows and exports, and checks that nothing is left.",
            run: CMD.remove,
            more: { text: "turno-browser remove", href: `${DOCS}/reference/cli#turno-browser-remove` },
          },
        ],
      },
    ],
  },
  layers: {
    label: "where it sits",
    headline: ["The layer ", "above the driver", "."],
    lead: "A driver moves the browser. turno-browser decides which browser that is, whose session it carries, which secrets reach the page and never a result, which clicks wait for you, and how long it stays open. Playwright is underneath.",
    figure: "Four layers, top to bottom: your agents, turno-browser, the driver and your Chrome.",
    rows: [
      { name: "your agents", items: ["Claude Code", "Codex", "Cursor", "Copilot CLI", "Gemini CLI"] },
      {
        name: "turno-browser",
        items: [
          "identities",
          "vault and passkeys",
          "person steps",
          "the last click",
          "policy",
          "tabs and lifecycle",
          "shared tabs",
          "record, teach and replay",
          "live view",
          "portable sessions",
        ],
      },
      { name: "the driver", items: ["Playwright"] },
      { name: "the browser", items: ["Chrome", "Brave", "Edge"] },
    ],
    beside: "Each agent reaches it over MCP.",
    more: { text: "How it compares", href: `${DOCS}/alternatives` },
  },
  setup: {
    label: "two ways in",
    headline: ["On its own, or ", "with turno", "."],
    alone: {
      title: "On its own",
      text: "turno-browser is its own package. Install it, add an identity and point your agent at it. On Windows it installs the same way, with no admin rights.",
      commands: [
        { run: CMD.install, note: "The package and its command." },
        {
          run: CMD.init,
          note: "Asks a name for the identity, opens Chrome so you sign in by hand, and registers it with your agent, or prints the block to paste.",
        },
      ],
      clients: { label: "sets itself up for", items: ["Claude Code", "Codex", "Cursor", "Copilot CLI", "Gemini CLI", "any MCP client"] },
      more: { text: "The same steps, one command at a time", href: `${DOCS}/get-started#add-an-identity` },
      also: { text: "No Node on the machine? A standalone executable", href: `${DOCS}/get-started#install-without-node` },
    },
    withTurno: {
      title: "With turno",
      text: "turno's gateway runs one browser server for every session of every agent, and stops it when nobody uses it.",
      commands: [
        { run: CMD.withTurnoInstall, note: "Both packages." },
        { run: CMD.withTurnoAdd, note: "The identity. It prints its mcp.toml block." },
        { run: CMD.withTurnoServe, note: "Writes the block into mcp.toml and syncs, so every session reaches it." },
      ],
      more: { text: "What turno does", href: "/" },
    },
  },
  use: {
    label: "acceptable use",
    text: "Use it with your own accounts, on sites whose terms allow automated access by you, and at a human pace. Do not use it to get around access controls, paywalls or rate limits, to scrape at scale, or to access accounts that are not yours.",
    more: { text: "Read the full note", href: `${DOCS}/natural-language-and-captchas#acceptable-use` },
  },
  start: {
    label: "start",
    headline: ["Two commands, and ", "your agent is signed in", "."],
    text: "Install it. Then turno-browser init asks a name for the identity, opens Chrome so you sign in by hand, and gives it to your agent.",
    docs: "Read the docs",
    home: "See turno",
  },
};

const es: BrowserCopy = {
  hero: {
    eyebrow: "turno-browser · Código abierto · Apache-2.0 · macOS, Linux y Windows",
    headline: ["Un navegador que tus agentes usan con ", "tus cuentas", "."],
    hook: "Inicia sesión con tus contraseñas, códigos y passkeys sin mostrárselos al modelo, y te deja a ti los clics que importan.",
    lead: "Un servidor MCP para Claude Code, Codex, Cursor, Copilot CLI y Gemini CLI, en tu máquina. Maneja el Chrome, Brave o Edge que ya tienes, con un perfil por identidad que conserva tu sesión, y trae una bóveda, los pasos que te pasa a ti y flujos que puede volver a correr.",
    docs: "Leer la documentación",
    figure: "Una ventana de Chrome de la identidad school: con sesión iniciada, dos páginas activas y tres en pausa, y un campo de contraseña con el valor oculto.",
    prompt: {
      label: "Copiar una instrucción para tu agente",
      copied: "Copiado. Pégalo en tu agente.",
      text: PROMPT.es,
    },
    later: "library.example.org",
  },
  facts: [
    { title: "Más de 70 herramientas desde el primer arranque", text: "Páginas, formularios, pestañas, almacenamiento, la bóveda y los flujos, listos en cuanto tu agente se conecta." },
    { title: "En tu máquina", text: "Sin navegador en la nube, sin telemetría y sin cobro por hora." },
    { title: "Sin cuenta ni API key", text: "Maneja el Chrome, Brave o Edge que ya tienes." },
    { title: "Gratis y de código abierto", text: "Apache-2.0, en macOS, Linux y Windows." },
  ],
  measured: {
    label: "medido, con el método público",
    headline: ["Números que puedes ", "comprobar", "."],
    lead: "Cada uno compara la misma tarea de dos formas, en la fecha que se indica. La documentación dice cómo se midió cada uno, con el archivo de resultados cuando lo hay.",
    items: [
      {
        before: "875",
        after: "385",
        unit: "MB",
        what: "La memoria de Chrome en una sesión de cinco pestañas: unos 875 MB con los valores por defecto, unos 385 MB en modo de pocos recursos mientras el agente trabaja.",
        when: "Medido el 2026-11-30",
        more: { text: "Cómo se midió la memoria", href: `${DOCS}/tabs#what-it-saves` },
      },
      {
        before: "12,238",
        after: "3,786",
        unit: "tokens",
        what: "Un snapshot de la portada de Hacker News, completo y compacto. Cada elemento sobre el que el agente puede actuar conservó su referencia.",
        when: "Medido el 2026-11-25",
        more: { text: "Cómo se midieron los snapshots", href: `${DOCS}/actions#snapshots` },
      },
      {
        before: "16,969",
        after: "13,676",
        unit: "ms",
        what: "Las once tareas de la suite de evaluación con 0.19.0 y con 0.20.0, mediana de tres rondas. Todas las tareas pasaron con las dos, y una llamada que solo lee tarda más o menos lo mismo que antes.",
        when: "Medido el 2026-12-19",
        more: { text: "La corrida, tarea por tarea", href: "/docs/benchmarks#turno-browser-0200-against-0190" },
      },
      {
        before: "3",
        after: "0",
        unit: "clics errados",
        what: "Un flujo repetido en cinco versiones modificadas de un formulario: 3 clics en el elemento equivocado en 45 pasos antes de que cada paso revisara su elemento, ninguno después. Un paso cuyo elemento cambió se rechaza.",
        when: "Medido el 2026-11-30",
        more: { text: "Cómo se midieron las repeticiones", href: `${DOCS}/flows#the-element-must-be-the-same-one` },
      },
    ],
  },
  pains: {
    title: "Empieza por tu problema",
    items: [
      { text: "Mi agente abre un navegador sin mi sesión", to: "identities" },
      { text: "No quiero que un modelo vea mis contraseñas", to: "vault" },
      { text: "Quiero hacer yo los clics que pagan o envían", to: "control" },
      { text: "Un navegador abierto se come mi máquina", to: "tabs" },
      { text: "Mi agente vuelve a descifrar la misma página cada vez", to: "replay" },
    ],
  },
  chapters: {
    identities: {
      tab: "identidades",
      label: "un perfil por identidad",
      headline: ["Con la sesión iniciada ", "antes de que llegue el agente", "."],
      lead: "Cada identidad es un perfil real de Chrome en tu máquina. Inicias sesión a mano una vez y las cookies se quedan ahí. Después el agente abre ese mismo navegador y sigue donde lo dejaste.",
      commands: [
        { prompt: "$", run: CMD.add, note: "Una identidad nueva con su propio perfil persistente de Chrome." },
        { prompt: "$", run: CMD.login, note: "Abre su Chrome. Inicia sesión a mano una vez y cierra la ventana." },
        { prompt: "tool", run: TOOL.navigate, note: "El agente abre el sitio en ese perfil, con la sesión ya iniciada.", copyable: false },
      ],
      aside: "El perfil guarda cookies vivas. Trata su carpeta como credenciales.",
      more: { text: "Identidades y ajustes", href: `${DOCS}/identities` },
      rest: "todavía no hay identidades",
    },
    vault: {
      tab: "bóveda",
      label: "contraseñas y passkeys fuera del modelo",
      headline: ["El modelo ", "nunca ve", " tus contraseñas."],
      lead: "Una identidad guarda por sitio un usuario, una contraseña, el secreto de un código de un solo uso y passkeys, en el llavero de tu sistema. El agente pide iniciar sesión por el nombre del sitio. La herramienta llena el formulario o responde a la solicitud de passkey, solo en las direcciones de ese sitio, y oculta cada valor en los resultados que siguen.",
      commands: [
        { prompt: "$", run: CMD.vaultAdd, note: "La contraseña y el secreto del código se piden sin mostrarse en pantalla." },
        {
          prompt: "tool",
          run: TOOL.login,
          note: "El agente nombra el sitio. La herramienta llena el usuario, la contraseña y el código vigente, y envía el formulario.",
          copyable: false,
        },
        {
          prompt: "$",
          run: CMD.passkeyAdd,
          note: "Abre el Chrome de la identidad en el sitio. Agrega una passkey en su página de seguridad y la bóveda la guarda. El agente también puede agregar una con browser_passkey_register.",
        },
        {
          prompt: "tool",
          run: `${TOOL.login} { method: "passkey" }`,
          note: "La herramienta inicia sesión con la passkey guardada. El resultado nombra la passkey por su etiqueta y nunca lleva una clave.",
          copyable: false,
        },
      ],
      aside: "Una contraseña o un código que escribas tú tampoco llega al modelo: en el snapshot aparece [sensitive field]. Si una página pide una passkey que la bóveda no tiene, el navegador pasa a ti, para Touch ID, tu teléfono o una llave de seguridad.",
      more: { text: "Bóveda y passkeys", href: `${DOCS}/vault` },
      rest: "todavía no hay nada guardado",
    },
    control: {
      tab: "control",
      label: "tú sigues al mando",
      headline: ["Los pasos que te tocan ", "siguen siendo tuyos", "."],
      lead: "El agente trabaja en una ventana que puedes ver, con sus pasos listados junto a la página. Cuando llega a un paso que solo tú puedes hacer, te pasa el navegador. Cuando un clic pagaría, enviaría, publicaría o borraría algo, se detiene y el clic es tuyo. Y puedes tomar el control cuando quieras.",
      commands: [
        {
          prompt: "…",
          run: "cada paso, junto a la página",
          note: "El panel lateral de Chrome, en la propia ventana del agente, muestra el paso que corre ahora y los anteriores, con Pausar y Devolver el control. No hay nada que abrir.",
          copyable: false,
        },
        {
          prompt: "tool",
          run: TOOL.requestHuman,
          note: "Una contraseña, un captcha o un segundo factor: la pestaña pasa al frente con la instrucción y un botón de listo, y tu sistema muestra una notificación. El agente se entera de que terminaste, nunca de lo que escribiste.",
          copyable: false,
        },
        {
          prompt: "tool",
          run: TOOL.click,
          note: "Un clic que haría un pedido, un pago, enviaría un mensaje o dinero, publicaría algo o confirmaría un borrado no se hace. El agente te lo pide, y el aviso dice qué hace el clic, tomado de la página.",
          copyable: false,
        },
        {
          prompt: "$",
          run: CMD.live,
          note: "Abre la vista en vivo junto a la ventana del agente. Haz clic o escribe ahí, o en la propia ventana del agente, y el agente espera. El navegador vuelve a él 5 segundos después de tu última acción, y se le dice qué cambió.",
        },
      ],
      aside: "Los pasos intermedios, como Agregar al carrito o Continuar al pago, nunca cuentan como el último clic. En los casos de prueba de turno se detectan los 21 actos en inglés y español, y no se detiene ninguno de los 24 clics inofensivos que comparten sus palabras. Con el consentimiento, que solo tú activas desde tu propia terminal, el agente hace el último clic él mismo en tus propias cuentas.",
      more: { text: "Vista en vivo y tomar el control", href: `${DOCS}/live-view` },
      rest: "el agente trabajando",
    },
    tabs: {
      tab: "pestañas",
      label: "un navegador que limpia solo",
      headline: ["Abierto por horas, ", "sigue ligero", "."],
      lead: "Un agente que navega una hora deja decenas de páginas abiertas. turno-browser les pone un tope, pausa las que nadie usa y cierra Chrome cuando ningún agente lo llama. La siguiente llamada lo abre otra vez con el mismo perfil.",
      commands: [
        { prompt: "tool", run: TOOL.tabs, note: "El agente abre una novena página. Se cierra la que lleva más tiempo sin usarse, nunca su pestaña actual.", copyable: false },
        { prompt: "…", run: "5 minutos sin uso", note: "Una página que nadie usa pasa a una página en blanco y deja de correr. Se carga de nuevo cuando el agente la necesita.", copyable: false },
        { prompt: "…", run: "15 minutos sin llamadas", note: "Chrome se cierra. La siguiente llamada lo abre otra vez, con el mismo perfil y las mismas cookies.", copyable: false },
        { prompt: "$", run: CMD.set, note: "Cada límite es un ajuste de la identidad." },
      ],
      aside: "Por defecto: 8 páginas, en pausa a los 5 minutos, cerradas a los 15. Cuando el sistema reporta presión de memoria al arrancar Chrome, el modo de pocos recursos se activa solo: 2 páginas, en pausa a los 2 minutos, Chrome cerrado tras 5 minutos sin llamadas y la caché de atrás y adelante apagada. Una sesión de cinco pestañas pasó de unos 875 MB a unos 385 MB mientras el agente trabajaba (2026-11-30).",
      more: { text: "Pestañas y ciclo de vida", href: `${DOCS}/tabs#tabs` },
      rest: "ocho páginas abiertas",
    },
    replay: {
      tab: "repetir",
      label: "flujos, modo enseñar y repetición",
      headline: ["Muéstraselo una vez, ", "y lo repite", "."],
      lead: "Cada sesión que corre el agente se guarda como un flujo, y tú puedes enseñarle uno haciendo la tarea una vez en la ventana de la identidad. Una repetición corre los pasos sin tener que entender la página otra vez, y cada paso revisa que actúa sobre el mismo elemento con el que se grabó.",
      commands: [
        {
          prompt: "…",
          run: "cada sesión, guardada como flujo",
          note: "Las acciones del agente en un sitio quedan escritas como un flujo que puede volver a correr, y se conservan los 20 más recientes. Nunca se guarda una contraseña ni un código de un solo uso.",
          copyable: false,
        },
        {
          prompt: "$",
          run: CMD.teach,
          note: "Haces la tarea una vez en la ventana de la identidad y cada paso queda escrito. Lo que escribes se vuelve un parámetro, un campo de contraseña no guarda ningún valor y un inicio de sesión de la bóveda se vuelve un solo paso browser_login.",
        },
        {
          prompt: "$",
          run: CMD.replay,
          note: "Corre los pasos en el Chrome de la identidad, sin agente y sin tener que entender la página. El agente corre el mismo flujo con browser_replay.",
        },
        {
          prompt: "…",
          run: "el elemento cambió",
          note: "Antes de que corra un paso, el elemento que encontró debe coincidir con el grabado: rol, nombre, etiqueta, región y página. Si es otro, la repetición se detiene en lugar de hacer clic, dice qué cambió y devuelve un snapshot nuevo.",
          copyable: false,
        },
      ],
      aside: "En cinco versiones modificadas de un formulario, las repeticiones pasaron de 3 clics en el elemento equivocado en 45 pasos a ninguno (2026-11-30). Un parámetro sensible nunca va como valor en la línea de comandos: sale del llavero o de una pregunta oculta.",
      more: { text: "Flujos y repetición", href: `${DOCS}/flows#flows-record-and-replay` },
      rest: "todavía no hay flujos",
    },
  },
  pictures: {
    list: "Pasos: elige uno para correrlo en la imagen",
    identities: {
      figure: "El perfil de Chrome de la identidad school, primero vacío, luego con la sesión iniciada a mano y después abierto por un agente. Elige un paso para correrlo aquí.",
      you: "tú",
      agent: "agente",
      onDisk: "perfil en disco",
      none: "todavía no hay identidades",
      notYet: "sin sesión todavía",
      byHand: "inicias sesión a mano",
      signedIn: "sesión iniciada",
      kept: "cookies guardadas",
      arrived: "la página abre con la sesión iniciada: las cookies ya estaban en el perfil",
      page: "Mis cursos",
    },
    tabs: {
      figure: "Las páginas abiertas en el Chrome de una identidad y lo que pasa con ellas con el tiempo. Elige un paso para correrlo aquí.",
      cap: "máximo",
      current: "la pestaña del agente",
      running: "activas",
      parked: "en pausa",
      later5: "5 min después",
      later15: "15 min después",
      chromeClosed: "Chrome cerrado",
      onDisk: "perfil y cookies en disco",
      again: "la siguiente llamada abre Chrome otra vez con el mismo perfil, con la sesión iniciada",
      written: "guardado en los ajustes de la identidad: máximo 12 páginas, en pausa a los 10 minutos",
      idle: "15 minutos sin llamadas de herramientas: Chrome se cierra",
    },
    vault: {
      figure: "Una página de inicio de sesión, el llavero del sistema que guarda su contraseña, su código y su passkey, y lo que ve el modelo. Elige un paso para correrlo aquí.",
      keychain: "llavero del sistema",
      page: "la página",
      model: "lo que ve el modelo",
      nothing: "nada todavía",
      hidden: "oculto",
      username: "usuario",
      password: "contraseña",
      code: "código de un solo uso",
      stored: "guardado en el llavero del sistema, nunca en texto plano",
      signIn: "Iniciar sesión",
      notPart: "El modelo no participa en este paso.",
      passkey: "passkey",
      security: "Passkeys",
      addPasskey: "Agregar una passkey",
      withPasskey: "Iniciar sesión con una passkey",
      passkeyStored: "la bóveda guarda la passkey con su etiqueta; la clave nunca llega al agente",
    },
    control: {
      figure: "La ventana de Chrome del agente con el panel lateral a la derecha: el agente trabajando, un paso que pasa a ti, un pago que espera tu clic y el control en tus manos. Elige un paso para correrlo aquí.",
      panel: "panel lateral",
      now: "ahora",
      steps: ["Abrir la página de cuotas", "Elegir el semestre de otoño", "Continuar al pago"],
      instruction: "Escribe tu contraseña y presiona Iniciar sesión.",
      done: "Listo",
      pay: "Pagar $95.50",
      you: "tú",
      yours: "el último clic es tuyo",
      controls: "tienes el control",
      results: [
        "cada paso en el panel lateral, junto a la página",
        "presionaste Listo: el agente sigue, sin saber lo que escribiste",
        "sin clic: el agente te lo pide, y el aviso dice qué hace el clic",
        "5 segundos después de tu última acción el navegador vuelve al agente, con lo que cambió",
      ],
    },
    replay: {
      figure: "Los pasos de un flujo como los lista el panel lateral, y luego una repetición que revisa cada elemento y se detiene en uno que cambió. Elige un paso para correrlo aquí.",
      flow: "submit-timesheet",
      steps: ['browser_login { site: "campus" }', "Clic en Timesheet", "Escribir en Hours", "Clic en Submit"],
      recorded: "grabado",
      taught: "enseñado",
      param: "parámetro",
      same: "mismo elemento",
      changed: "otro elemento",
      results: [
        "los pasos de la sesión, guardados como flujo",
        "4 pasos escritos; el inicio de sesión es un solo paso browser_login",
        "4 de 4 pasos, cada uno en su elemento grabado",
        'se detuvo antes del paso 4: su nombre es "Delete timesheet", no "Submit"',
      ],
    },
  },
  watch: {
    label: "lo real",
    headline: ["Míralo trabajar. ", "Entra", " cuando quieras."],
    lead: "Capturas de turno-browser trabajando: el panel lateral en la propia ventana de Chrome del agente, la vista en vivo que abres junto a ella y la revisión de una tarea que enseñaste.",
    shots: {
      live: {
        alt: "La vista en vivo con efectos Balanced mientras el agente escribe en un formulario de pago: el campo donde escribe, el cursor del agente y sus pasos a la derecha",
        altDark:
          'La vista en vivo mientras el agente espera a la persona: una franja ámbar, un recuadro sobre el botón Finish y la tarjeta "Now" que dice que es tu turno, con el botón "I am done"',
        caption: "La vista en vivo: la pestaña del agente con cada acción dibujada en su color, la línea de tiempo de sus pasos, Pausar y Devolver el control.",
      },
      side: {
        alt: 'El panel lateral mientras el agente inicia sesión en una tienda de prueba: la tarjeta "Now" dice que escribe en el campo Username (13 caracteres), con Pause y Hand back, y sus pasos abajo',
        altDark: 'El panel lateral en tema oscuro mientras el agente espera a la persona: una tarjeta ámbar le pide escribir la contraseña e iniciar sesión, con el botón "I am done"',
        caption: "El panel lateral en la propia ventana del agente: el paso que corre ahora, los anteriores y una tarjeta ámbar cuando te espera.",
      },
      teach: {
        alt: "La revisión en el panel lateral de un inicio de sesión enseñado: el campo Username (13 caracteres escritos, que se piden en cada corrida con ese valor por defecto), el campo Password marcado como nunca guardado y un clic en Login, cada uno con un nombre editable y un botón para quitarlo, y luego Save flow y Discard",
        caption: "La revisión del modo enseñar: lo que escribiste solo aparece como su longitud, y la contraseña nunca se guarda.",
      },
    },
    more: [
      { text: "El panel lateral", href: `${DOCS}/live-view#the-side-panel-in-the-agents-window` },
      { text: "La vista en vivo, y una corrida grabada", href: `${DOCS}/live-view#the-live-view` },
      { text: "Modo enseñar", href: `${DOCS}/teach-mode` },
    ],
  },
  box: {
    label: "todo lo que trae",
    headline: ["Todo lo demás ", "viene incluido", "."],
    lead: "Casi todo funciona en cuanto lo instalas. Lo demás está a un comando, y ese comando va en su tarjeta. turno-browser show imprime cada valor de una identidad y de dónde viene.",
    more: { text: "Qué sale de tu máquina, y qué nunca", href: `${DOCS}/what-leaves-your-machine` },
    groups: [
      {
        id: "see",
        label: "míralo y guíalo",
        items: [
          {
            id: "cursor",
            title: "Mira dónde está el agente",
            text: "Cuando puedes ver el navegador, Chrome mismo resalta el elemento sobre el que actúa el agente y muestra una onda en cada uno de sus clics, pintados encima de la página. `cursor: on` dibuja en cambio una flecha con el nombre del agente y una insignia en la página.",
            run: CMD.cursor,
            more: { text: "El cursor del agente", href: `${DOCS}/agent-cursor` },
          },
          {
            id: "live",
            title: "Míralo trabajar, toma el control",
            text: "El panel lateral de la propia ventana de Chrome del agente lista sus pasos junto a la página. `turno-browser live` abre la vista completa desde otra ventana: la pestaña del agente, cada tipo de acción en su color y la línea de tiempo. Ninguno muestra lo que escribió el agente, solo cuántos caracteres.",
            run: CMD.live,
            more: { text: "Vista en vivo", href: `${DOCS}/live-view` },
            words: ["seguir al agente", "pausar", "devolver el control"],
          },
          {
            id: "notify",
            title: "Una notificación cuando te necesita",
            text: "Tu sistema te avisa cuando el agente te espera (un paso de persona, una passkey, un captcha que ningún servicio resuelve) y cuando termina una corrida larga, sin instalar nada. El texto oculta los mismos valores que los resultados del agente.",
            more: { text: "Notificaciones", href: `${DOCS}/live-view#notifications` },
          },
          {
            id: "spanish",
            title: "En español para una identidad en español",
            text: "Con un idioma español (`es`, `es-MX`, `es-419`), lo que una persona ve en el navegador está en español: la vista en vivo, el aviso y el botón de listo de un paso de persona, la insignia del cursor del agente y la página que abre `login`. Los resultados de las herramientas y la línea de comandos siguen en inglés.",
            run: CMD.locale,
            more: { text: "Valores por defecto", href: `${DOCS}/identities#defaults` },
          },
        ],
      },
      {
        id: "tokens",
        label: "menos que leer, menos idas y vueltas",
        items: [
          {
            id: "snapshot",
            title: "Páginas compactas para el modelo",
            text: "Los snapshots conservan cada elemento sobre el que el agente puede actuar y el texto que hace falta leer, y dejan fuera el resto. Una página que sigue siendo muy larga llega como un índice que `browser_read` lee por partes, y una acción que se queda en la página responde con lo que cambió: 262 tokens al abrir el menú Code de la página de un repositorio de GitHub, contra 7,683 de la página completa.",
            run: TOOL.read,
            more: { text: "Snapshots", href: `${DOCS}/actions#snapshots` },
          },
          {
            id: "batch",
            title: "Veinte acciones, una llamada",
            text: "`browser_batch` corre hasta 20 acciones en una llamada, cada una con una revisión opcional de lo que la página debe mostrar después. La primera que falla detiene el lote con un código estable, como `ELEMENT_COVERED`, que nombra el elemento que estorba, y un snapshot de la página.",
            run: TOOL.batch,
            more: { text: "Acciones", href: `${DOCS}/actions#actions` },
          },
          {
            id: "wait",
            title: "Pasos que terminan cuando la página acabó",
            text: "Después de un clic, una tecla o un texto, la espera termina en cuanto la página respondió sus solicitudes y dibujó dos cuadros sin cambios, nunca después de un tope que puedes bajar. Una parte de la página que cambia sola una y otra vez, como un reloj o un carrusel, queda fuera de la espera cuando turno ya la vio cambiar así; el contenido que una página agrega después se espera con `browser_wait_for`. La captura de la grabación y la escritura del flujo ocurren después del resultado.",
            run: CMD.settle,
            more: { text: "Acciones", href: `${DOCS}/actions#actions` },
          },
          {
            id: "act",
            title: "Acciones en lenguaje natural",
            text: "`browser_act` ejecuta una instrucción corta en la pestaña actual, `browser_extract` lee datos de la página como JSON y `browser_observe` propone las llamadas sin correrlas. Sin configurar nada: el servidor toma lo primero que responda entre el modelo de tu propio cliente, una clave de OpenAI o Anthropic en el entorno, y la CLI de Claude Code o Codex con tu sesión.",
            run: CMD.show,
            more: { text: "Acciones en lenguaje natural", href: `${DOCS}/natural-language-and-captchas#natural-language-actions` },
            words: ["acepta el aviso de cookies y abre el segundo resultado"],
          },
          {
            id: "captcha",
            title: "Captchas resueltos, o que pasan a ti",
            text: "Con la clave de un servicio de resolución, en identity.json o en el entorno, `browser_solve_captcha` encuentra un widget de reCAPTCHA v2, hCaptcha, Turnstile o Friendly Captcha, envía su clave pública del sitio y la dirección de la página a ese servicio, y pone el token de vuelta en la página. Sin clave, el captcha pasa a ti.",
            run: CMD.captcha,
            more: { text: "Resolución de captchas", href: `${DOCS}/natural-language-and-captchas#captcha-solving` },
            words: ["tu servicio", "token"],
          },
        ],
      },
      {
        id: "accounts",
        label: "tus cuentas siguen siendo tuyas",
        items: [
          {
            id: "sharing",
            title: "Varios agentes, un navegador",
            text: "Varias sesiones de agentes usan a la vez el Chrome de una identidad cuando llegan al mismo servidor: el gateway de turno, o `turno-browser do`. Cada una trabaja en sus propias pestañas, nunca en una que tiene otra sesión, y `browser_close` cierra solo las suyas. `turno-browser tabs <id>` y `sessions <id>` muestran qué sesión tiene cada pestaña. `turno-browser host set --max-browsers 4` fija un tope de navegadores que corren a la vez en la máquina: un arranque que lo pase espera un lugar libre.",
            run: TOOL.close,
            more: { text: "Compartir un navegador", href: `${DOCS}/sharing` },
            words: ["sesión"],
          },
          {
            id: "storage",
            title: "Cookies y almacenamiento, sesiones ocultas",
            text: "El agente puede leer y escribir cookies, localStorage y sessionStorage, y guardar el estado del almacenamiento, mientras los valores que mantienen tu sesión se leen como `[masked]`. Un valor de sesión que parece aleatorio también se oculta en todos los demás resultados, incluido `document.cookie`. Una máscara escrita de vuelta conserva la sesión.",
            run: TOOL.storageState,
            more: { text: "Cookies y tokens guardados", href: `${DOCS}/vault#cookies-and-stored-tokens` },
          },
          {
            id: "passkeys",
            title: "Tus passkeys salen cuando tú lo decides",
            text: "`vault passkey export` escribe las passkeys de un sitio para un gestor de contraseñas: la exportación protegida con contraseña de Bitwarden, o archivos `.passkey` de KeePassXC. Solo lo ejecutas tú: ninguna herramienta del agente exporta una passkey, y el comando se niega a correr en una sesión de agente.",
            run: CMD.passkeyExport,
            more: { text: "Sacar una passkey", href: `${DOCS}/vault#getting-a-passkey-out` },
          },
          {
            id: "policy",
            title: "Una política que ninguna herramienta del agente puede cambiar",
            text: "Una política lista los dominios que pueden mostrar las pestañas de una identidad, apaga funciones de forma definitiva y dice si los inicios de sesión envían el formulario solos y quién agrega passkeys. Solo la línea de comandos la escribe: ninguna herramienta del agente puede cambiarla.",
            run: CMD.policy,
            more: { text: "Política de la identidad", href: `${DOCS}/policy` },
          },
          {
            id: "consent",
            title: "Consentimiento, en tus propias cuentas",
            text: "`set <id> --consent full`, desde tu propia terminal, deja que el agente haga él mismo el último clic (comprar, enviar, publicar, borrar) y escriba los códigos de un solo uso. Los valores de la bóveda, las cookies y los tokens siguen ocultos, y el agente sigue sin escribir nunca una contraseña. El comando se rechaza dentro de una sesión de agente, y una política puede prohibirlo. El consentimiento se aplica cuando arranca el servidor: reinicia el que esté corriendo.",
            run: CMD.consent,
            more: { text: "Consentimiento", href: `${DOCS}/policy#consent` },
          },
          {
            id: "health",
            title: "Sabe cuándo venció una sesión",
            text: 'Una revisión de salud nombra una página que muestra algo solo con la sesión iniciada, y `login` encuentra una por sí solo. Con una revisión que tú fijes, si falta la prueba, las llamadas te piden volver a iniciar sesión. Cada captcha, "verifica que eres tú" o bloqueo que encuentra la identidad va a un registro de reputación, con los nombres de host y nunca el contenido de la página.',
            run: CMD.reputation,
            more: { text: "Salud de la sesión", href: `${DOCS}/identities#session-health` },
          },
          {
            id: "pace",
            title: "Un ritmo para tus propias sesiones en un sitio",
            text: "`set <id> --pace <host/path>=<n>/<window>` y `--pace-default` guardan un ritmo en la identidad. Una navegación y las solicitudes fetch y XHR de la página esperan hasta su turno, y el resultado lo dice en `### Pace`; una solicitud cuyo turno está a más de 60 s se detiene con `PACE_LIMIT`. Las solicitudes que mandan los propios scripts del agente también cuentan.",
            run: CMD.pace,
            more: { text: "Un ritmo para tus propias sesiones", href: `${DOCS}/network#a-pace-for-your-own-sessions-on-a-site` },
          },
          {
            id: "leaves",
            title: "Qué sale de tu máquina",
            text: "turno-browser no tiene cuenta, ni servidor propio, ni telemetría. Además de los sitios que abres, los datos solo salen por las funciones que lista su página de documentación, como una acción en lenguaje natural hacia el modelo que la responde, y las credenciales de la bóveda solo van al sitio al que pertenecen.",
            more: { text: "Qué sale de tu máquina", href: `${DOCS}/what-leaves-your-machine` },
          },
        ],
      },
      {
        id: "browser",
        label: "el navegador que quieras",
        items: [
          {
            id: "browsers",
            title: "Chrome, Brave o Edge",
            text: "Una identidad abre en Google Chrome, salvo que nombres Brave o Edge. En una máquina sin ninguno, `turno-browser install-browser` descarga Chrome for Testing en la caché de tu usuario, sin contraseña de administrador.",
            run: CMD.browser,
            more: { text: "Elegir el navegador", href: `${DOCS}/identities#choosing-the-browser` },
          },
          {
            id: "attach",
            title: "Conéctalo a tu propio Chrome",
            text: "Se conecta al Chrome que ya tienes abierto en lugar de abrir otro, así el agente trabaja en tu navegador real, con tus sesiones. Chrome te pide permitir cada conexión.",
            run: CMD.attach,
            more: { text: "Conectar", href: `${DOCS}/engines#attach-to-your-chrome` },
          },
          {
            id: "read",
            title: "Modo lectura",
            text: "Corre la identidad en Lightpanda, un navegador sin ventana que construye la página sin acomodarla ni dibujarla, para leer páginas rápido y con poca memoria: después de tres páginas de prueba ocupaba 80 MB contra 1,160 MB de un Chrome sin ventana (2026-11-30). Tú instalas Lightpanda; turno nunca lo descarga.",
            run: CMD.readMode,
            more: { text: "Modo lectura", href: `${DOCS}/engines#read-mode-lightpanda` },
          },
          {
            id: "camoufox",
            title: "Camoufox",
            text: "Corre una identidad en Camoufox, una versión de Firefox, con su propio perfil. Tú lo instalas y lo mantienes al día.",
            run: CMD.camoufox,
            more: { text: "Camoufox", href: `${DOCS}/engines#camoufox` },
          },
          {
            id: "network",
            title: "Un proxy por identidad",
            text: "Manda una identidad por su propio proxy HTTP o SOCKS, y revisa por dónde sale el proxy (una consulta al día a GeoJS) contra la zona horaria y el idioma de la identidad. `--proxy` lo configura en una línea: la contraseña se pide sin mostrarse en pantalla y se guarda en el almacén de secretos, nunca en identity.json. Sin proxy propio, Chrome sigue el proxy del sistema y `show` lo nombra.",
            run: CMD.proxy,
            more: { text: "Red y user agent", href: `${DOCS}/network#network-and-user-agent` },
          },
          {
            id: "geolocation",
            title: "Una geolocalización por identidad",
            text: "`--geolocation` fija dónde se les dice a las páginas de la identidad que están, para los sitios a los que `--permissions` deja preguntar, en el Chrome que abre turno. `exit` toma el punto de donde sale el proxy y, sin proxy, niega la ubicación a todos los sitios. Solo tú la fijas, desde tu propia terminal, y un cambio se aplica la próxima vez que se abre ese Chrome.",
            run: CMD.geolocation,
            more: { text: "Geolocalización", href: `${DOCS}/identities#geolocation` },
          },
          {
            id: "extensions",
            title: "Tus propias extensiones",
            text: "Una identidad carga tus propias extensiones Manifest V3 sin empaquetar cada vez que turno abre su Chrome para un agente. Solo tú agregas una, desde tu propia terminal. Una extensión ve todas las páginas de la identidad, incluidos los campos que llena un inicio de sesión: agrega solo las que sean de tu confianza. `show` y `doctor` nombran cada extensión con su versión, y avisan cuando su carpeta cambió desde que la agregaste. Una política puede apagarlas, y una exportación de sesión nunca las lleva.",
            run: CMD.extension,
            more: { text: "Tus propias extensiones", href: `${DOCS}/identities#your-own-extensions` },
          },
          {
            id: "lighter",
            title: "Páginas más ligeras",
            text: "Bloquea los rastreadores, imágenes, video o fuentes que indiques, y guarda imágenes, fuentes, hojas de estilo y scripts en disco solo para esa identidad.",
            run: CMD.lighter,
            more: { text: "Bloqueo y caché", href: `${DOCS}/network#blocking-and-the-resource-cache` },
          },
          {
            id: "humanize",
            title: "Entrada como la de una persona",
            text: "El puntero recorre una curva hasta un punto dentro del objetivo, el botón se queda presionado un momento y el texto se escribe tecla por tecla. Por defecto el nivel depende de la página: apagado en localhost y para leer, light para actuar, y full en páginas de inicio de sesión, pago y soporte, y en un sitio que le puso un desafío a la identidad.",
            run: CMD.humanize,
            more: { text: "Entrada como la de una persona", href: `${DOCS}/actions#human-like-input` },
          },
        ],
      },
      {
        id: "move",
        label: "muévelo, automatízalo, quítalo",
        items: [
          {
            id: "export",
            title: "Lleva una sesión a otra máquina",
            text: "Cookies, almacenamiento del sitio y los ajustes de la identidad en un archivo cifrado con una frase que tú escribes. Caduca a los 7 días, o hasta 90 si así lo eliges. Con `--with-vault` el archivo lleva también la bóveda (usuarios, contraseñas, secretos de códigos de un solo uso y passkeys), y solo lo puedes ejecutar tú: en una sesión de agente se rechaza.",
            run: CMD.export,
            more: { text: "Mover una sesión", href: `${DOCS}/moving-a-session` },
          },
          {
            id: "shell",
            title: "Manéjalo desde la terminal",
            text: "`turno-browser do` corre una llamada de herramienta desde tu terminal: abre una página, lee su árbol, haz clic en una referencia. `do <id> tools` lista las herramientas que ofrece el servidor de la identidad, y `call <tool> --help` imprime los parámetros de una herramienta.",
            run: CMD.doSnapshot,
            more: { text: "Desde la terminal", href: `${DOCS}/actions#from-the-shell` },
          },
          {
            id: "checks",
            title: "doctor, status y show",
            text: "`doctor` revisa los navegadores, un arranque de prueba y cada identidad, y `--fix` limpia candados que quedaron viejos. `status` muestra cada identidad de un vistazo, y `show` imprime cada ajuste y valor por defecto con su origen.",
            run: CMD.doctor,
            more: { text: "Doctor", href: `${DOCS}/identities#doctor` },
          },
          {
            id: "capture",
            title: "El tráfico de la sesión y una página, guardados",
            text: "`browser_capture` lleva un registro de solo lectura del tráfico propio de la sesión: las solicitudes fetch, XHR y de documento de sus pestañas, a través de las navegaciones, con las credenciales ocultas. Con `bodies: true` también guarda los cuerpos de texto, y `get` muestra los de una solicitud, con los valores ocultos. `browser_save_page` guarda en una sola llamada la captura de pantalla de la pestaña, su HTML con los valores ocultos y un PDF en una carpeta nueva, y devuelve sus rutas; `do <id> save` lo hace desde la terminal.",
            run: TOOL.savePage,
            more: { text: "Guardar una página", href: `${DOCS}/actions#saving-a-page` },
          },
          {
            id: "rewrite",
            title: "Reescribe las solicitudes de una página",
            text: "`browser_route_rewrite` manda las solicitudes que coinciden con un patrón a otra URL del mismo sitio, pone o quita encabezados de la solicitud y edita un cuerpo POST de texto, dentro de Chrome. Nunca pone ni quita `Cookie`, `Authorization`, `Proxy-Authorization` ni `Host`, y una solicitud en la que turno encuentra un valor de la bóveda sigue sin cambios. Una regla cambia solo las solicitudes de su propia sesión, termina con la sesión, y `browser_route_list` muestra qué cambió.",
            run: TOOL.routeRewrite,
            more: { text: "Reescribir solicitudes", href: `${DOCS}/network#rewriting-requests` },
          },
          {
            id: "record",
            title: "Grabaciones",
            text: "Las acciones de cada sesión guardadas como un flujo, y una captura después de cada acción, con un tope de 200MB y nunca de una página donde entró un valor de la bóveda o un secreto, hasta que navega.",
            run: CMD.record,
            more: { text: "Grabaciones", href: `${DOCS}/flows#recordings-and-traces` },
          },
          {
            id: "remove",
            title: "Se configura con un script, se quita limpio",
            text: "`init` con `--identity`, `--agent`, `--yes` y `--json` configura una identidad sin hacer preguntas e imprime un solo reporte de lo que hizo. `remove` detiene lo que corre, saca la identidad de cada agente, borra sus credenciales de la bóveda, su perfil, sus flujos y sus exportaciones, y revisa que no quede nada.",
            run: CMD.remove,
            more: { text: "turno-browser remove", href: `${DOCS}/reference/cli#turno-browser-remove` },
          },
        ],
      },
    ],
  },
  layers: {
    label: "dónde se ubica",
    headline: ["La capa ", "encima del driver", "."],
    lead: "Un driver mueve el navegador. turno-browser decide qué navegador es, de quién es la sesión que lleva, qué secretos llegan a la página y nunca a un resultado, qué clics te esperan y cuánto tiempo sigue abierto. Debajo está Playwright.",
    figure: "Cuatro capas, de arriba abajo: tus agentes, turno-browser, el driver y tu Chrome.",
    rows: [
      { name: "tus agentes", items: ["Claude Code", "Codex", "Cursor", "Copilot CLI", "Gemini CLI"] },
      {
        name: "turno-browser",
        items: [
          "identidades",
          "bóveda y passkeys",
          "pasos de persona",
          "el último clic",
          "política",
          "pestañas y ciclo de vida",
          "pestañas compartidas",
          "grabar, enseñar y repetir",
          "vista en vivo",
          "sesiones portables",
        ],
      },
      { name: "el driver", items: ["Playwright"] },
      { name: "el navegador", items: ["Chrome", "Brave", "Edge"] },
    ],
    beside: "Cada agente llega a él por MCP.",
    more: { text: "Cómo se compara", href: `${DOCS}/alternatives` },
  },
  setup: {
    label: "dos formas de empezar",
    headline: ["Solo, o ", "con turno", "."],
    alone: {
      title: "Solo",
      text: "turno-browser es su propio paquete. Instálalo, agrega una identidad y conecta tu agente. En Windows se instala igual, sin permisos de administrador.",
      commands: [
        { run: CMD.install, note: "El paquete y su comando." },
        {
          run: CMD.init,
          note: "Pregunta un nombre para la identidad, abre Chrome para que inicies sesión a mano y la registra con tu agente, o imprime el bloque para pegar.",
        },
      ],
      clients: { label: "se configura para", items: ["Claude Code", "Codex", "Cursor", "Copilot CLI", "Gemini CLI", "cualquier cliente MCP"] },
      more: { text: "Los mismos pasos, un comando a la vez", href: `${DOCS}/get-started#add-an-identity` },
      also: { text: "¿Sin Node en la máquina? Un ejecutable independiente", href: `${DOCS}/get-started#install-without-node` },
    },
    withTurno: {
      title: "Con turno",
      text: "El gateway de turno corre un solo servidor de navegador para todas las sesiones de todos los agentes, y lo detiene cuando nadie lo usa.",
      commands: [
        { run: CMD.withTurnoInstall, note: "Los dos paquetes." },
        { run: CMD.withTurnoAdd, note: "La identidad. Imprime su bloque de mcp.toml." },
        { run: CMD.withTurnoServe, note: "Escribe el bloque en mcp.toml y sincroniza, para que cada sesión llegue a ella." },
      ],
      more: { text: "Qué hace turno", href: "/" },
    },
  },
  use: {
    label: "uso aceptable",
    text: "Úsalo con tus propias cuentas, en sitios cuyos términos te permitan el acceso automatizado, y a ritmo humano. No lo uses para sortear controles de acceso, muros de pago o límites, para extraer datos a gran escala, ni para entrar a cuentas que no son tuyas.",
    more: { text: "Leer la nota completa", href: `${DOCS}/natural-language-and-captchas#acceptable-use` },
  },
  start: {
    label: "empezar",
    headline: ["Dos comandos, y ", "tu agente ya tiene tu sesión", "."],
    text: "Instálalo. Después turno-browser init pregunta un nombre para la identidad, abre Chrome para que inicies sesión a mano y se la da a tu agente.",
    docs: "Leer la documentación",
    home: "Ver turno",
  },
};

const COPY: Record<Lang, BrowserCopy> = { en, es };

export function browserCopy(lang: Lang): BrowserCopy {
  return COPY[lang];
}
