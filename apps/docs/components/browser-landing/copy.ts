import { asLang, type Lang } from "../landing/copy";
import type { ChapterId, MomentId } from "./data";

/*
 * Every word of the turno browser landing, in the order of the page, by language. Components
 * take their part as a prop. Placeholders in braces ({identity}, {agent}, {url}, {say},
 * {agents}) are filled with fill() (fill.ts). Plain data only: the hero and the problems are
 * client components, so nothing here may be a function, and client components import only the
 * types of this file.
 */

/** A heading or line with one part set apart (italic in the accent, or muted). */
export interface Marked {
  before: string;
  em: string;
  after?: string;
}

export interface MomentCopy {
  /** The label of its tab under the window. */
  label: string;
  /** The title of the page in the window's tab, and its address. */
  tab: string;
  url: string;
  /** What you asked, in the pill that shows while the window flies out and back. */
  ask: string;
  /** What the agent says when it is done, in the bubble at the window's corner. */
  say: string;
  /** The three steps of the side panel: the tool or action, and what it did. */
  steps: [string, string][];
}

export interface TerminalRow {
  /** A command, shown after a $ prompt. */
  cmd?: string;
  /** A tool call, shown after the word "tool". */
  tool?: string;
  /** Lines of output, in monospace. */
  out?: string[];
  /** A line of output that reports a stop, in the error color. */
  err?: string;
  /** What the row means, in plain text. */
  note?: string;
}

export interface ProblemCopy {
  /** The name on its card and the problem in the reader's words. */
  name: string;
  problem: string;
  kicker: string;
  title: Marked;
  body: string;
  note: string;
  link: { text: string; path: string };
  rows: TerminalRow[];
}

export interface HeroCopy {
  /** The name of the hero section for screen readers. */
  label: string;
  tagline: Marked;
  you: string;
  satellites: {
    signed: string;
    vault: string;
    vaultNote: string;
    click: string;
    clickNote: string;
    tabs: string;
    replay: string;
  };
  window: {
    otherTabs: [string, string];
    driving: string;
    steps: string;
    pause: string;
    stepsNote: string;
    /** The description of the window for screen readers. */
    figure: string;
  };
  moments: Record<MomentId, MomentCopy>;
  scenes: {
    signed: {
      owner: string;
      repo: string;
      visibility: string;
      status: string;
      nav: string[];
      files: [string, string][];
      note: string;
    };
    vault: {
      title: string;
      user: string;
      fromVault: string;
      oneTime: string;
      submit: string;
      modelLabel: string;
      model: Marked;
    };
    click: {
      warning: string;
      title: string;
      lines: [string, string][];
      total: [string, string];
      pay: string;
      note: string;
    };
    tabs: {
      pages: { host: string; state: string; kind: "agent" | "running" | "parked" }[];
      note: string;
    };
    replay: {
      name: string;
      sub: string;
      steps: { text: string; tag: string; param?: boolean }[];
      note: string;
    };
  };
  momentsLabel: string;
  identitiesLabel: string;
  install: { command: string; copy: string; copied: string; label: string };
  docs: string;
  platforms: string;
  and: string;
}

export interface PitchCopy {
  statements: { line: Marked; drawing: string; accent?: boolean }[];
  paragraph: string;
  facts: string[];
}

export interface ProblemsCopy {
  title: Marked;
  lead: string;
  label: string;
  /** The word on the button drawn on the "your click" card. */
  pay: string;
  tool: string;
  items: Record<ChapterId, ProblemCopy>;
}

/** A sentence with one link in it. */
export interface Linked {
  before: string;
  link: string;
  after: string;
}

/** A sentence with one command or tool name in it, set in monospace. */
export interface WithCode {
  before: string;
  code: string;
  after: string;
}

export interface MeasureCopy {
  /** The word at the top of the card, and the date of the measurement. */
  kind: string;
  date: string;
  /** The text and the docs path of the link that says how it was measured. */
  how: string;
  path: string;
  /** The drawing, for screen readers. */
  figure: string;
  unit: string;
  down: string;
  text: string;
}

export interface MeasuredCopy {
  title: Marked;
  lead: string;
  /** "Measured {date}". */
  measured: string;
  memory: MeasureCopy & { was: string; now: string };
  tokens: MeasureCopy;
  time: MeasureCopy & { was: string; wasValue: string; now: string; nowValue: string; gap: string };
  replay: MeasureCopy & { was: string; now: string };
}

export interface CompareRow {
  name: string;
  /** Its mark in /browser/logos/; turno browser has none (its own window mark is drawn). */
  logo?: string;
  cells: [string, string, string, string];
}

export interface CompareCopy {
  title: Marked;
  lead: string;
  /** The three steps of a call: who does it, and what. */
  way: { lead: string; before: string; code?: string; after?: string }[];
  /** The layered drawing, for screen readers; {agents} is the list of agents. */
  figure: string;
  agents: string;
  core: string;
  driver: string;
  browser: string;
  /** The labels on the line between the layers, top to bottom. */
  hops: [string, string, string];
  /** The parts of turno browser in the middle layer, in the order of their icons. */
  parts: string[];
  head: [string, string, string, string, string];
  rows: CompareRow[];
  note: Linked;
  notePath: string;
}

export interface BoxGroup {
  title: string;
  items: string[];
  /** The command at the foot of the card. */
  cmd?: string;
}

export interface BoxCopy {
  title: Marked;
  lead: WithCode;
  steer: BoxGroup;
  read: BoxGroup;
  browser: BoxGroup;
  accounts: BoxGroup;
  move: BoxGroup;
  /** The words drawn in the cards' pictures. */
  drawn: {
    timesheet: string;
    toastTitle: string;
    toast: string;
    pause: string;
    handBack: string;
    batch: string;
    oneCall: string;
    network: [string, string, string];
    cookies: string;
    cookieSite: string;
    /** A cookie and its value as shown; masked ones are set apart. */
    cookieRows: { name: string; value: string; masked?: boolean }[];
    ship: { from: string; file: string; to: string };
    term: string[];
  };
  foot: Linked;
  footPath: string;
}

/** A step of the live view or the side panel: the kind of action sets the color of its dot. */
export interface StepRow {
  kind: "type" | "think" | "click" | "read" | "nav";
  text: string;
  time: string;
}

export interface WatchText {
  title: Marked;
  body: string;
  link: string;
  path: string;
}

export interface WatchCopy {
  title: Marked;
  lead: string;
  /** Words both drawn panels share. */
  typing: string;
  pause: string;
  handBack: string;
  now: string;
  steps: string;
  live: {
    figure: string;
    name: string;
    effects: [string, string, string];
    url: string;
    page: string;
    sub: string;
    project: string;
    projectValue: string;
    hours: string;
    typeInto: string;
    notes: string;
    submit: string;
    draft: string;
    legend: [string, string, string, string];
    legendNote: string;
    nowStep: string;
    typed: string;
    rows: StepRow[];
    time: string;
    caption: { strong: string; text: string; link: string; path: string };
  };
  side: {
    figure: string;
    name: string;
    liveView: string;
    nowStep: string;
    typed: string;
    rows: StepRow[];
    waiting: string;
    waitingNote: string;
  };
  teach: {
    figure: string;
    name: string;
    review: string;
    note: string;
    username: string;
    typed: string;
    keep: string;
    password: string;
    never: string;
    click: string;
    save: string;
    discard: string;
  };
  texts: WatchText[];
}

export interface InstallStep {
  cmd: string;
  text: string;
}

export interface InstallCopy {
  title: Marked;
  /** The name of the tab list, and its two tabs. */
  ways: string;
  alone: string;
  turno: string;
  aloneSteps: InstallStep[];
  turnoSteps: InstallStep[];
  noNode: string;
  noNodePath: string;
  setsUp: string;
  anyClient: string;
  agent: {
    title: string;
    /** The prompt as the page shows it, and as the button copies it. */
    shown: string;
    prompt: string;
    copy: string;
    copied: string;
  };
}

export interface ClosingCopy {
  title: Marked;
  turno: string;
  legal: Linked;
  legalPath: string;
  parked: { drawing: string; text: Linked };
}

export interface LandingCopy {
  meta: { title: string; description: string };
  hero: HeroCopy;
  pitch: PitchCopy;
  problems: ProblemsCopy;
  measured: MeasuredCopy;
  compare: CompareCopy;
  box: BoxCopy;
  watch: WatchCopy;
  install: InstallCopy;
  closing: ClosingCopy;
}

const en: LandingCopy = {
  meta: {
    title: "turno-browser: A browser your agents use with your accounts",
    description:
      "A browser your agents use with your accounts. It signs in with your passwords, codes and passkeys without showing them to the model, and leaves the clicks that matter to you.",
  },
  hero: {
    label: "turno browser",
    tagline: { before: "A browser your agents use ", em: "with your accounts." },
    you: "you",
    satellites: {
      signed: "github.com",
      vault: "sign in",
      vaultNote: "from the vault",
      click: "checkout",
      clickNote: "yours",
      tabs: "8 tabs",
      replay: "replay",
    },
    window: {
      otherTabs: ["campus.example.edu", "docs.example.com"],
      driving: "{agent} is driving",
      steps: "Steps",
      pause: "Pause",
      stepsNote: "What the agent types shows here as a count of characters.",
      figure: "A Chrome window of the identity {identity} on {url}, driven by {agent}, with its steps listed in the side panel. {say}",
    },
    moments: {
      signed: {
        label: "signed in",
        tab: "wimo-dev/turno",
        url: "github.com/wimo-dev/turno",
        ask: "Open the turno repo on GitHub",
        say: "Already signed in. The cookies were in this profile.",
        steps: [
          ["browser_navigate", "github.com/wimo-dev/turno"],
          ["browser_snapshot", "signed in, no login page"],
          ["browser_read", "README.md"],
        ],
      },
      vault: {
        label: "vault",
        tab: "Sign in to GitHub",
        url: "github.com/login",
        ask: "Sign in to GitHub for me",
        say: "Signed in. I never saw the password.",
        steps: [
          ["browser_navigate", "github.com/login"],
          ["browser_login", 'site "github", from the vault'],
          ["filled 3 fields", "hidden as [vault: ...]"],
        ],
      },
      click: {
        label: "your click",
        tab: "Fall term fees",
        url: "campus.example.edu/fees",
        ask: "Pay my fall term fees",
        say: "This click pays, so it is yours.",
        steps: [
          ["browser_navigate", "campus.example.edu/fees"],
          ["browser_snapshot", "a total of $95.50"],
          ["browser_click", "not clicked: it is yours"],
        ],
      },
      tabs: {
        label: "tabs",
        tab: "Hacker News",
        url: "news.ycombinator.com",
        ask: "Read these eight pages",
        say: "Five pages parked. Chrome stays light.",
        steps: [
          ["browser_tabs", "8 pages open"],
          ["parked 5 tabs", "unused for 5 minutes"],
          ["browser_navigate", "news.ycombinator.com"],
        ],
      },
      replay: {
        label: "replay",
        tab: "Timesheet",
        url: "campus.example.edu/timesheet",
        ask: "Submit this week's timesheet",
        say: "Ran your flow again, step by step.",
        steps: [
          ["browser_replay", "submit-timesheet"],
          ["checked each element", "same as recorded"],
          ["4 of 4 steps", "done"],
        ],
      },
    },
    scenes: {
      signed: {
        owner: "wimo-dev",
        repo: "turno",
        visibility: "Public",
        status: "signed in",
        nav: ["Code", "Issues", "Pull requests", "Releases"],
        files: [
          ["apps", "docs site and landing"],
          ["packages", "turno, browser, core"],
          ["bench", "results, with the method"],
          ["README.md", "Apache-2.0"],
        ],
        note: "The page opens signed in: the cookies were already in the profile.",
      },
      vault: {
        title: "Sign in to GitHub",
        user: "dev-{identity}",
        fromVault: "from the vault",
        oneTime: "one-time code",
        submit: "Sign in",
        modelLabel: "what the model sees",
        model: {
          before:
            'Filled the username, password and one-time code of "github" from the vault of identity "{identity}" on https://github.com. The values are hidden as ',
          em: "[vault: ...]",
          after: " in every result.",
        },
      },
      click: {
        warning: "Not clicked. This click pays $95.50, so it is yours.",
        title: "Fall term fees",
        lines: [
          ["Tuition, one course", "$80.00"],
          ["Library", "$15.50"],
        ],
        total: ["Total", "$95.50"],
        pay: "Pay $95.50",
        note: "the last click is yours",
      },
      tabs: {
        pages: [
          { host: "news.ycombinator.com", state: "the agent's tab", kind: "agent" },
          { host: "github.com", state: "running", kind: "running" },
          { host: "en.wikipedia.org", state: "running", kind: "running" },
          { host: "docs.example.com", state: "parked", kind: "parked" },
          { host: "docs.example.com/api", state: "parked", kind: "parked" },
          { host: "campus.example.edu", state: "parked", kind: "parked" },
          { host: "library.example.org", state: "parked", kind: "parked" },
          { host: "example.com", state: "parked", kind: "parked" },
        ],
        note: "At most 8 pages. One nobody uses is parked after 5 minutes, and Chrome closes after 15 minutes without a call. The next call opens it again, still signed in.",
      },
      replay: {
        name: "submit-timesheet",
        sub: "a flow you taught once",
        steps: [
          { text: 'browser_login { site: "campus" }', tag: "same element" },
          { text: "Click Timesheet", tag: "same element" },
          { text: "Type into Hours", tag: "parameter", param: true },
          { text: "Click Submit", tag: "same element" },
        ],
        note: "4 of 4 steps, each on its recorded element. A step whose element changed is refused, never clicked.",
      },
    },
    momentsLabel: "The moment shown in the window",
    identitiesLabel: "The identity",
    install: {
      command: "npm install --global turno-browser",
      copy: "Copy",
      copied: "Copied",
      label: "Copy the install command",
    },
    docs: "Read the docs",
    platforms: "Open source · Apache-2.0 · macOS, Linux and Windows · for {agents}",
    and: "and",
  },
  pitch: {
    statements: [
      { line: { before: "Every agent opens a browser ", em: "with nobody signed in." }, drawing: "Sign in to continue" },
      { line: { before: "Or rents one ", em: "in someone else's cloud." }, drawing: "billed by the hour" },
      { line: { before: "", em: "Give yours the one you already have." }, drawing: "signed in, on your machine", accent: true },
    ],
    paragraph:
      "turno browser is an MCP server on your machine. It drives the Chrome, Brave or Edge you already have, with one signed-in profile per identity. It signs in with your passwords, codes and passkeys without showing them to the model, and leaves the clicks that matter to you.",
    facts: ["Over 70 tools from the first run", "No cloud browser, no telemetry", "No account, no API key", "No bill per hour"],
  },
  problems: {
    title: { before: "Start from ", em: "your problem." },
    lead: "Five things go wrong when an agent gets a browser. Pick yours and see what turno browser does about it.",
    label: "Problems",
    pay: "Pay",
    tool: "tool",
    items: {
      identities: {
        name: "identities",
        problem: "My agent opens a browser that is not signed in",
        kicker: "one profile per identity",
        title: { before: "Signed in ", em: "before the agent arrives." },
        body: "Each identity is a real Chrome profile on your machine. You sign in by hand once and the cookies stay there. The agent opens that same browser afterwards and starts where you left off.",
        note: "The profile holds live cookies. Treat its folder as credentials.",
        link: { text: "Identities and settings", path: "/docs/browser/identities" },
        rows: [
          { cmd: "turno-browser add school", out: ['identity "school" ready at ~/.local/share/turno/browser/identities/school'] },
          {
            cmd: "turno-browser login school",
            out: [
              'Opening Chrome for identity "school". Sign in to your sites, then close the window to save the session.',
              "Saved. Sites you opened: campus.example.edu. The agent starts with the same cookies on them.",
            ],
          },
          { tool: "browser_navigate", note: "The agent opens the site in that profile, already signed in." },
        ],
      },
      vault: {
        name: "vault",
        problem: "I do not want a model to see my passwords",
        kicker: "passwords, codes and passkeys stay out of the model",
        title: { before: "The model ", em: "never sees", after: " your passwords." },
        body: "An identity keeps a username, a password, a one-time code secret and passkeys per site, in your system keychain. The agent asks to sign in by the site's name. The tool fills the form or answers the passkey request, only on that site's own addresses, and hides every value from the results that follow.",
        note: "A password or a one-time code you type yourself stays out too: a snapshot shows [sensitive field]. A page that asks for a passkey the vault does not hold hands you the browser, for Touch ID, your phone or a security key.",
        link: { text: "Vault and passkeys", path: "/docs/browser/vault" },
        rows: [
          {
            cmd: "turno-browser vault add school campus --url https://campus.example.edu/login --totp",
            note: "The password and the one-time secret are asked with hidden prompts.",
          },
          {
            tool: "browser_login",
            out: [
              'Filled the username, password and one-time code of "campus" from the vault of identity "school" on https://campus.example.edu. The values are hidden as [vault: ...] in every result.',
            ],
          },
          { cmd: "turno-browser vault passkey add school campus", note: "Add a passkey on the site's security page and the vault keeps it." },
          { tool: 'browser_login { method: "passkey" }', note: "The result names the passkey by its label and never carries a key." },
        ],
      },
      control: {
        name: "your click",
        problem: "I want to make the clicks that pay or send myself",
        kicker: "a person in the loop",
        title: { before: "The steps that are yours ", em: "stay yours." },
        body: "The agent works in a window you can watch, its steps listed next to the page. When it reaches a step only you can do, it hands you the browser. When a click would pay, send, publish or delete, it stops and the click is yours. And you can take the controls whenever you want.",
        note: "Steps on the way, like Add to cart or Continue to payment, never count as the last click. With consent, which only you turn on from your own terminal, the agent makes the last click itself on your own accounts.",
        link: { text: "Live view and take-over", path: "/docs/browser/live-view" },
        rows: [
          {
            tool: "browser_request_human",
            note: "A password, a captcha or a second factor: the tab comes to the front with the instruction and a Done button. The agent learns that you finished, never what you typed.",
          },
          {
            tool: "browser_click",
            note: "A click that would place an order, pay, send a message or money, publish or confirm a deletion is not made. The agent asks you, and the banner says what the click does, from the page.",
          },
          {
            cmd: "turno-browser live school",
            note: "Opens the live view next to the agent's window. Click or type there and the agent waits. The browser goes back to it 5 seconds after your last input, and it is told what changed.",
          },
        ],
      },
      tabs: {
        name: "tabs",
        problem: "A browser left open eats my machine",
        kicker: "a browser that cleans up",
        title: { before: "Left open for hours, it ", em: "stays light." },
        body: "An agent that browses for an hour leaves dozens of pages behind. turno browser caps them, parks the ones nobody uses and closes Chrome when no agent is calling it. The next call opens it again with the same profile.",
        note: "When the system reports memory pressure as Chrome starts, low-resource mode turns on by itself: 2 pages, parked after 2 minutes, Chrome closed after 5 idle minutes. A five-tab session went from about 875 MB to about 385 MB while the agent worked (2026-11-30).",
        link: { text: "Tabs and lifecycle", path: "/docs/browser/tabs" },
        rows: [
          { tool: "browser_tabs", note: "The agent opens a ninth page. The least recently used one closes, never its current tab." },
          { out: ["parked a tab unused for 5 minutes on about:blank (https://docs.example.com/api); using it again loads that page"] },
          { cmd: "turno-browser set school --tabs-max 12 --tabs-park 10m", note: "Every limit is a setting of the identity." },
        ],
      },
      replay: {
        name: "replay",
        problem: "My agent works the same page out every time",
        kicker: "flows, teach mode and replay",
        title: { before: "Show it once, ", em: "run it again." },
        body: "Every session the agent runs is saved as a flow, and you can teach one by doing the task once in the identity's window. A replay runs the steps without working the page out, and each step checks that it acts on the same element it was recorded on.",
        note: "A password or a one-time code is never saved. A sensitive parameter is never a value on the command line: it comes from the keychain or a hidden prompt.",
        link: { text: "Flows and replay", path: "/docs/browser/flows" },
        rows: [
          {
            cmd: "turno-browser teach school --name submit-timesheet --url https://campus.example.edu/timesheet",
            note: "You do the task once and each step is written down. What you type becomes a parameter, and a vault sign-in becomes one browser_login step.",
          },
          {
            cmd: "turno-browser replay school submit-timesheet",
            note: "Runs the steps on the identity's Chrome without an agent. The agent runs the same flow with browser_replay.",
          },
          {
            err: 'stopped before step 4: its name is "Delete timesheet", not "Submit"',
            note: "When the element is another one, the replay stops instead of clicking, says what differs and returns a fresh snapshot.",
          },
        ],
      },
    },
  },
  measured: {
    title: { before: "Lighter on your machine.", em: "Lighter on your model." },
    lead: "The same task, done two ways and measured. Every figure carries its date and the page that says how it was taken.",
    measured: "Measured {date}",
    memory: {
      kind: "memory",
      date: "2026-11-30",
      how: "how",
      path: "/docs/browser/tabs#what-it-saves",
      figure: "Two bars of 35 blocks of 25 MB each. With the defaults all 35 are in use. In low-resource mode about 15 are.",
      was: "Chrome defaults",
      now: "low-resource mode, while the agent works",
      unit: "MB",
      down: "down from 875 MB",
      text: "Chrome's memory in a five-tab session: about 875 MB with the defaults, about 385 MB in low-resource mode while the agent works.",
    },
    tokens: {
      kind: "tokens",
      date: "2026-11-25",
      how: "how",
      path: "/docs/browser/actions#snapshots",
      figure: "A page snapshot drawn as 32 lines. About a third of them stay: the ones an agent can act on or needs to read.",
      unit: "tokens",
      down: "down from 12,238",
      text: "One snapshot of the Hacker News front page, whole and compact. Every element the agent can act on kept its ref.",
    },
    time: {
      kind: "time",
      date: "2026-12-19",
      how: "the run",
      path: "/docs/benchmarks#turno-browser-0200-against-0190",
      figure: "Two bars for the time of the same eleven tasks. The bar of 0.20.0 ends at about four fifths of the bar of 0.19.0.",
      was: "0.19.0",
      wasValue: "16,969 ms",
      now: "0.20.0",
      nowValue: "13,676 ms",
      gap: "3.3 s",
      unit: "ms",
      down: "down from 16,969",
      text: "The eleven tasks of the evaluation suite with 0.19.0 and with 0.20.0, median of three rounds. Every task passed with both.",
    },
    replay: {
      kind: "replay",
      date: "2026-11-30",
      how: "how",
      path: "/docs/browser/flows#the-element-must-be-the-same-one",
      figure: "Two grids of 45 steps, five replays of nine steps. Before, three steps clicked the wrong element. After, none.",
      was: "before, 3 wrong",
      now: "each step checks its element",
      unit: "wrong clicks",
      down: "down from 3 in 45 steps",
      text: "A flow replayed on five changed versions of a form: 3 clicks on the wrong element in 45 steps before each step checked its element, none after.",
    },
  },
  compare: {
    title: { before: "The layer", em: "above the driver." },
    lead: "A driver moves the browser. turno browser decides which browser that is, whose session it carries, which secrets reach the page and never a result, which clicks wait for you, and how long it stays open. Playwright is underneath.",
    way: [
      { lead: "Your agent asks.", before: "A tool call such as ", code: "browser_click", after: ", over MCP." },
      { lead: "turno browser decides.", before: "Whose signed-in profile, whether the policy allows the site, and whether this click is yours." },
      { lead: "The driver acts.", before: "Playwright moves the Chrome, Brave or Edge you already have." },
    ],
    figure:
      "Four layers, top to bottom: your agents ({agents}), turno browser with its ten parts, the driver Playwright, and the browser: Chrome, Brave or Edge. A call travels from the top layer to the bottom one.",
    agents: "your agents",
    core: "turno browser",
    driver: "the driver",
    browser: "the browser",
    hops: ["MCP · browser_click", "allowed · the click", "signed-in profile"],
    parts: [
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
    head: ["next to the tools you know", "where the browser runs", "passwords and the model", "left open on a laptop", "license and cost"],
    rows: [
      {
        name: "turno browser",
        cells: [
          "Your machine: your installed Chrome, one persistent profile per identity.",
          "A vault per identity in the system's secret store. The agent never sees the values, and they are hidden from later results.",
          "Chrome closes after 15 minutes without a call. 8 pages at most, unused ones parked.",
          "Apache-2.0, free.",
        ],
      },
      {
        name: "Playwright MCP",
        logo: "playwright.png",
        cells: [
          "Your machine: Chrome, Firefox, WebKit or Edge.",
          "A secrets file whose values are replaced in tool responses. Its docs call this a convenience, not a security feature.",
          "Headless closes after an hour without a call. A headed browser stays open unless you set it.",
          "Apache-2.0, free.",
        ],
      },
      {
        name: "chrome-devtools-mcp",
        logo: "chrome-devtools.png",
        cells: [
          "Your machine: Chrome or Chrome for Testing.",
          "Its docs say it exposes the browser's content to the MCP client.",
          "It starts the browser only when a tool needs one.",
          "Apache-2.0, free. Usage statistics go to Google unless you opt out.",
        ],
      },
      {
        name: "browser-use",
        logo: "browser-use.png",
        cells: [
          "Browser Use Cloud by default, or a local Chrome or Chromium.",
          "The model types a secret by name and the value is redacted. Its docs say this is not a sandbox.",
          "In its cloud, the browser takes no memory on your machine.",
          "MIT library. Models and cloud browsers are billed per use.",
        ],
      },
      {
        name: "Stagehand",
        logo: "browserbase.png",
        cells: [
          "A local Chrome, or Browserbase.",
          "Your code fills credentials, so the values never reach the model.",
          "On Browserbase, the browser takes no memory on your machine.",
          "MIT. Its actions call a model you pay for.",
        ],
      },
      {
        name: "Steel",
        logo: "steel.png",
        cells: [
          "Steel Cloud, or self-hosted with Docker or Node.",
          "Its MCP server hands the browser to a person at a login and redacts credentials.",
          "In its cloud, the browser takes no memory on your machine.",
          "Apache-2.0. Steel Cloud starts with free credits, then usage.",
        ],
      },
      {
        name: "Browserbase",
        logo: "browserbase.png",
        cells: [
          "Browserbase's cloud.",
          "A 1Password integration fills a login the user approves.",
          "In its cloud, the browser takes no memory on your machine.",
          "Hosted: a free plan, then billed per browser hour.",
        ],
      },
      {
        name: "agent-browser",
        logo: "vercel-labs.png",
        cells: [
          "Your machine, or a cloud provider.",
          "An encrypted auth vault. Its docs say passwords in it never reach the model's context.",
          "A headless browser closes after an hour without commands.",
          "Apache-2.0, free.",
        ],
      },
    ],
    note: {
      before:
        "Every claim about another project comes from its own docs or repository, checked on 2026-11-19. Projects change quickly, so check theirs before you decide. turno browser does not run in the cloud, has no SDK and does not do performance profiling: ",
      link: "the full comparison says when each one is the better choice",
      after: ". Names and marks belong to their projects.",
    },
    notePath: "/docs/browser/alternatives",
  },
  box: {
    title: { before: "Everything else", em: "in the box." },
    lead: {
      before: "It works the moment it is installed, and every setting is one command. ",
      code: "turno-browser show school",
      after: " prints every value of an identity and where it came from.",
    },
    steer: {
      title: "See it and steer it",
      items: [
        "The agent's cursor, drawn above the page",
        "Live view, pause and hand back",
        "A notification when it needs you",
        "In Spanish for a Spanish identity",
      ],
      cmd: "turno-browser live school",
    },
    read: {
      title: "Less to read",
      items: [
        "Compact pages for the model",
        "Twenty actions, one call",
        "Steps that end when the page is done",
        "Actions in plain words",
        "Captchas, solved with your solver's key or handed to you",
      ],
      cmd: "turno-browser set school --settle 100ms",
    },
    browser: {
      title: "The browser you want",
      items: [
        "Chrome, Brave or Edge",
        "Attach to your own Chrome",
        "Read mode on Lightpanda",
        "Camoufox",
        "A proxy and a geolocation per identity",
        "Your own extensions",
        "Lighter pages",
        "Human-like input",
      ],
      cmd: "turno-browser set school --browser brave",
    },
    accounts: {
      title: "Your accounts stay yours",
      items: [
        "Several agents, one browser",
        "Cookies and storage, sessions masked",
        "Passkeys leave when you say so",
        "A policy no tool of the agent can change",
        "Consent, on your own accounts",
        "Know when a session has expired",
        "A pace for your own sessions on a site",
      ],
      cmd: "turno-browser reputation school",
    },
    move: {
      title: "Move it, script it",
      items: [
        "Take a session to another machine",
        "Drive it from a shell",
        "doctor, status and show",
        "The session's traffic and a page, kept",
        "Rewrite a page's requests",
        "Recordings",
        "Set up by a script, removed cleanly",
      ],
    },
    drawn: {
      timesheet: "Timesheet",
      toastTitle: "turno browser",
      toast: "The agent waits for you",
      pause: "Pause",
      handBack: "Hand back",
      batch: "browser_batch",
      oneCall: "one call",
      network: ["proxy.example.com:8080", "48.86, 2.35", "es-MX"],
      cookies: "cookies",
      cookieSite: "campus.example.edu",
      cookieRows: [
        { name: "session", value: "[masked]", masked: true },
        { name: "csrf_token", value: "[masked]", masked: true },
        { name: "theme", value: "dark" },
      ],
      ship: { from: "laptop", file: "school.session", to: "devbox" },
      term: ["turno-browser export school --out school.session", "turno-browser do school snapshot", "turno-browser doctor"],
    },
    foot: { before: "No account, no server of its own and no telemetry. ", link: "What leaves your machine, and what never does", after: "." },
    footPath: "/docs/browser/what-leaves-your-machine",
  },
  watch: {
    title: { before: "Watch it work. ", em: "Step in", after: " when you want." },
    lead: "The live view you open from another window, the side panel in the agent's own window, and the review of a task you taught. Drawn here in the page's own style: the docs show the screens themselves.",
    typing: "Typing",
    pause: "Pause",
    handBack: "Hand back",
    now: "now",
    steps: "steps",
    live: {
      figure:
        "The live view of the identity school while Claude Code types into the Hours field of a timesheet: the agent's tab on the left with the field outlined, the step it runs now and the ones before it on the right, and a timeline below with Pause and Hand back.",
      name: "turno live",
      effects: ["Full", "Balanced", "Calm"],
      url: "campus.example.edu/timesheet",
      page: "Timesheet",
      sub: "Thesis seminar, this week",
      project: "Project",
      projectValue: "Thesis seminar",
      hours: "Hours",
      typeInto: "Type into",
      notes: "Notes",
      submit: "Submit",
      draft: "Save draft",
      legend: ["type", "click", "read", "navigate"],
      legendNote: "one color per kind of action",
      nowStep: "Type into Hours",
      typed: "typed 2 characters",
      rows: [
        { kind: "type", text: "Type into", time: "3 s" },
        { kind: "think", text: "Thought for 3 s", time: "" },
        { kind: "click", text: "Click", time: "2 s" },
        { kind: "read", text: "Read the page", time: "0.1 s" },
        { kind: "nav", text: "Open campus.example.edu", time: "2 s" },
      ],
      time: "00:10",
      caption: {
        strong: "The live view.",
        text: " The agent's tab with each action drawn in its own color, the timeline of its steps, Pause and Hand back. ",
        link: "The live view, and a recorded run",
        path: "/docs/browser/live-view#the-live-view",
      },
    },
    side: {
      figure:
        "The side panel while the agent signs in: the step it runs now, Pause and Hand back, the steps before it, and an amber card for when it waits for you.",
      name: "turno browser",
      liveView: "Live view",
      nowStep: "Type into Username",
      typed: "typed 13 characters",
      rows: [
        { kind: "read", text: "Read the page", time: "0.0 s" },
        { kind: "read", text: "Locate an element", time: "0.0 s" },
        { kind: "read", text: "Read the page", time: "0.0 s" },
        { kind: "nav", text: "Open campus.example.edu", time: "2 s" },
      ],
      waiting: "Waiting for you",
      waitingNote: "The amber card, when a step is yours.",
    },
    teach: {
      figure:
        "The review of a taught sign-in: the Username field asked at each run, the Password field marked as never kept, a click on Login, then Save flow and Discard.",
      name: "turno browser",
      review: "Review campus-sign-in",
      note: "Rename a step, choose how each value is kept, then save. Values you typed are never shown here.",
      username: "Type into Username",
      typed: "typed 13 characters",
      keep: "Ask each run, typed value as default",
      password: "Type into Password",
      never: "Never kept: asked at each run",
      click: "Click Login",
      save: "Save flow",
      discard: "Discard",
    },
    texts: [
      {
        title: { before: "The side panel, ", em: "in the agent's own window." },
        body: "The step it runs now, the ones before it, and an amber card when it waits for you. Nothing to open.",
        link: "The side panel",
        path: "/docs/browser/live-view#the-side-panel-in-the-agents-window",
      },
      {
        title: { before: "Teach mode's review, ", em: "before anything is saved." },
        body: "What you typed shows only as its length, and the password is never kept.",
        link: "Teach mode",
        path: "/docs/browser/teach-mode",
      },
    ],
  },
  install: {
    title: { before: "On your machine ", em: "in two commands." },
    ways: "Two ways in",
    alone: "On its own",
    turno: "With turno",
    aloneSteps: [
      {
        cmd: "npm install --global turno-browser",
        text: "The package and its command. On Windows it installs the same way, with no admin rights.",
      },
      {
        cmd: "turno-browser init",
        text: "Asks a name for the identity, opens Chrome so you sign in by hand, and registers it with your agent, or prints the block to paste.",
      },
    ],
    turnoSteps: [
      { cmd: "npm install --global turno-cli turno-browser", text: "Both packages." },
      { cmd: "turno identity add browser:school", text: "The identity. It prints its mcp.toml block." },
      {
        cmd: "turno browser serve school",
        text: "Writes the block into mcp.toml and syncs, so every session reaches it. turno's gateway runs one browser server for every session of every agent, and stops it when nobody uses it.",
      },
    ],
    noNode: "No Node on the machine? A standalone executable",
    noNodePath: "/docs/browser/get-started#install-without-node",
    setsUp: "sets itself up for",
    anyClient: "any MCP client",
    agent: {
      title: "Or let your agent do it.",
      shown:
        "Set up turno-browser for me. Run `npm install --global turno-browser`. Ask me what to call the identity, then run `turno-browser init --identity <name> --agent <agent> --yes` with your own agent name: it creates the identity and registers it with you. In your session it skips the sign-in, so tell me to run `turno-browser login <name>` myself: I sign in by hand.",
      prompt:
        "Set up turno-browser for me. Run `npm install --global turno-browser`. Ask me what to call the identity, then run `turno-browser init --identity <name> --agent <agent> --yes` with your own agent name (for example claude-code): it creates the identity and registers it with you. In your session it skips the sign-in, so tell me to run `turno-browser login <name>` myself: I sign in by hand. The docs are at https://turno.wimo.dev/llms.txt.",
      copy: "Copy a prompt for your agent",
      copied: "Copied. Paste it into your agent.",
    },
  },
  closing: {
    title: { before: "Two commands, and ", em: "your agent is signed in." },
    turno: "See turno",
    legal: {
      before:
        "Use it with your own accounts, on sites whose terms allow automated access by you, and at a human pace. Do not use it to get around access controls, paywalls or rate limits, to scrape at scale, or to access accounts that are not yours. ",
      link: "Read the full note",
      after: ".",
    },
    legalPath: "/docs/browser/natural-language-and-captchas#acceptable-use",
    parked: {
      drawing: "parked",
      text: { before: "turno browser is part of ", link: "turno", after: ". Nobody is calling this one, so it is parked." },
    },
  },
};

/*
 * Spanish: the metadata is today's Spanish title and description of /browser. Every other string
 * falls back to English until Phase 2b writes the Spanish landing.
 */
const es: LandingCopy = {
  ...en,
  meta: {
    title: "turno-browser: Un navegador que tus agentes usan con tus cuentas",
    description:
      "Un navegador que tus agentes usan con tus cuentas. Inicia sesión con tus contraseñas, códigos y passkeys sin mostrárselos al modelo, y te deja a ti los clics que importan.",
  },
};

const COPY: Record<Lang, LandingCopy> = { en, es };

export function landingCopy(lang: string): LandingCopy {
  return COPY[asLang(lang)];
}
