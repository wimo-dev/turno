import type { ChapterId, MomentId } from "./data";

/*
 * Every word of the turno browser landing, in the order of the page, by language. Components
 * take their part as a prop. Placeholders in braces ({identity}, {agent}, {url}, {say},
 * {agents}) are filled with fill() (fill.ts). Plain data only: the hero and the problems are
 * client components, so nothing here may be a function, and client components import only the
 * types of this file.
 */

/** A heading or line with one part set apart (in the accent, or muted). */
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
    /**
     * What the notch at the top of the page says, in the product's own words: while the agent
     * reads, while a sign-in from the vault runs (what it does, and what the agent never sees),
     * when the last click is the person's, between calls, and once a run has ended (the word, then
     * its steps and seconds).
     */
    notch: {
      read: string;
      login: [string, string];
      turn: string;
      thinking: string;
      done: [string, string];
    };
    steps: string;
    pause: string;
    stepsNote: string;
    /** The description of the window for screen readers; {notch} is what its notch says. */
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
  install: { command: string; copy: string; copied: string; failed: string; label: string };
  docs: string;
  platforms: string;
  and: string;
}

export interface PitchCopy {
  statements: { line: Marked; drawing: string; accent?: boolean }[];
  paragraph: string;
  facts: string[];
}

/** A panel of "Give your agent hands": its words, its command and the page that says more. */
export interface HandCopy {
  kicker: string;
  title: Marked;
  body: string;
  /** Figures under the words, each with what it counts. */
  facts?: [string, string][];
  /** The command at the foot of the panel, when the panel has a setting of its own. */
  cmd?: string;
  /** A short line over the command that says what it does. */
  cmdLead?: string;
  /** Where to read more: a docs path, or an anchor of this page ("#measured"). */
  link: { text: string; path: string };
  /** A second page, when a sentence of the panel points somewhere else. */
  more?: { text: string; path: string };
  /** The drawing, for screen readers. */
  figure: string;
}

/** A line under a panel that says where a figure comes from, with the link to it. */
export interface SourceCopy {
  text: string;
  link: string;
  path: string;
}

export interface HandsCopy {
  title: Marked;
  lead: string;
  input: HandCopy & {
    /** The words drawn: the button, the field and what is typed into it, and the two labels. */
    drawn: { target: string; field: string; typed: string; overshoot: string; keys: string };
  };
  place: HandCopy & {
    /** One row per identity of the dial, in its order: where it is, how it speaks, what opens it. */
    drawn: { city: string; zone: string; lang: string; browser: string }[];
    source: SourceCopy;
  };
  captcha: HandCopy & {
    /** The words on the widget, and the three ways a captcha ends: which, and who answers. */
    drawn: { widget: string; routes: [string, string][] };
  };
  lean: HandCopy & {
    drawn: {
      tokens: string;
      full: string;
      got: string;
      /** The long article whole, then what it costs: its table of contents, and each part read. */
      article: string;
      articleToc: string;
      articlePart: string;
      click: string;
      before: string;
      now: string;
    };
    sources: SourceCopy[];
  };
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
  replay: MeasureCopy & { was: string; now: string; refused: string; unreached: string };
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
    /** For screen readers; {identity} and {agent} are those of the demo's default identity. */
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
    /** The prompt as the page shows it, and as the button copies it ({agentId}: an agent's id). */
    shown: string;
    prompt: string;
    copy: string;
    copied: string;
    failed: string;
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
  hands: HandsCopy;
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
      otherTabs: ["portal.example.com", "docs.example.com"],
      notch: {
        read: "Reading the page",
        login: ["Signing in", "the agent never sees the password"],
        turn: "The last click is yours",
        thinking: "Thinking",
        done: ["Done", "4 steps · 6 s"],
      },
      steps: "Steps",
      pause: "Pause",
      stepsNote: "What the agent types shows here as a count of characters.",
      figure:
        "A Chrome window of the identity {identity} on {url}, driven by {agent}. A dark notch hangs from the top edge of its page and says: {notch}. Its steps are listed in the side panel. {say}",
    },
    moments: {
      signed: {
        label: "signed in",
        tab: "wimo-dev/turno-browser",
        url: "github.com/wimo-dev/turno-browser",
        ask: "Open the turno repo on GitHub",
        say: "Already signed in. The cookies were in this profile.",
        steps: [
          ["browser_navigate", "github.com/wimo-dev/turno-browser"],
          ["browser_snapshot", "signed in, no login page"],
          ["browser_read", "README.md"],
        ],
      },
      vault: {
        label: "vault",
        tab: "Sign in to GitHub",
        url: "github.com/login",
        ask: "Sign in to GitHub for me",
        say: "Signing in. I never see the password.",
        steps: [
          ["browser_navigate", "github.com/login"],
          ["browser_login", 'site "github", from the vault'],
          ["filled 3 fields", "hidden as [vault: ...]"],
        ],
      },
      click: {
        label: "your click",
        tab: "Invoice 1042",
        url: "portal.example.com/billing",
        ask: "Pay this month's invoice",
        say: "This click pays, so it is yours.",
        steps: [
          ["browser_navigate", "portal.example.com/billing"],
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
        url: "portal.example.com/timesheet",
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
        title: "Invoice 1042",
        lines: [
          ["Team plan, one seat", "$80.00"],
          ["Storage", "$15.50"],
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
          { host: "portal.example.com", state: "parked", kind: "parked" },
          { host: "library.example.org", state: "parked", kind: "parked" },
          { host: "example.com", state: "parked", kind: "parked" },
        ],
        note: "At most 8 pages. One nobody uses is parked after 5 minutes, and Chrome closes after 15 minutes without a call. The next call opens it again, still signed in.",
      },
      replay: {
        name: "submit-timesheet",
        sub: "a flow you taught once",
        steps: [
          { text: 'browser_login { site: "portal" }', tag: "same element" },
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
      failed: "Copy failed",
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
    facts: ["Open source, Apache-2.0", "No cloud browser, no telemetry", "No account, no sign-up", "No bill per hour"],
  },
  hands: {
    title: { before: "Give your agent ", em: "hands." },
    lead: "Reading a page is the easy part. Using one takes hands: a pointer that moves like yours, a place to be, an answer when a page asks if you are human, and pages light enough to act on fast.",
    input: {
      kicker: "human-like input",
      title: { before: "Moves like you.", em: "Types like you." },
      body: "When it clicks or types on a site, the pointer travels a curve and short text goes in key by key. At its fullest the pointer speeds up and slows down, overshoots on a long move and corrects, and the typing leaves longer gaps between words. It picks the level by itself: fullest on sign-in, payment and checkout pages, lighter on the rest.",
      facts: [
        ["4 to 8%", "longer than the straight line, in one arc"],
        ["40 to 90 ms", "with the button down"],
        ["80 characters", "key by key outside a plain search box; longer text goes in at once"],
        ["Chrome's own input", "every event goes through it"],
      ],
      cmd: "turno-browser set work --humanize full",
      cmdLead: "Fullest on every page:",
      link: { text: "How it moves and types", path: "/docs/browser/actions#human-like-input" },
      figure:
        "The path of a pointer to a Submit button: one curve that passes the button a little, then comes back to it. Under it, a line of text typed key by key, with wider gaps between words.",
      drawn: { target: "Submit", field: "Notes", typed: "ready for review", overshoot: "overshoots, then corrects", keys: "key by key" },
    },
    place: {
      kicker: "stealth",
      title: { before: "New city. New browser.", em: "Same hands." },
      body: "Give each identity its own proxy, location, time zone and language, and pick the browser it opens in: Chrome, Brave, Edge or Chromium. Or Camoufox, a third party's build of Firefox, with everything but the location. What you set stays the same from one session to the next.",
      facts: [
        ["0 of 31", "Sannysoft tests failed"],
        ["0%", "headless on CreepJS"],
        ["16 of 16", "passed on rebrowser"],
        ["Identical", "JA4 and HTTP/2, to plain Chrome"],
      ],
      cmd: "turno-browser set work --timezone Europe/Madrid",
      cmdLead: "A time zone, for example:",
      link: { text: "Identities and their settings", path: "/docs/browser/identities#settings-that-do-not-change" },
      figure:
        "Three identities, each with its orb, a city, a time zone, a language and a browser: work in Madrid on Chrome, personal in Tokyo on Brave, client in New York on Edge. The arrow of the same agent goes from one to the next.",
      drawn: [
        { city: "Madrid", zone: "Europe/Madrid", lang: "es-ES", browser: "Chrome" },
        { city: "Tokyo", zone: "Asia/Tokyo", lang: "ja-JP", browser: "Brave" },
        { city: "New York", zone: "America/New_York", lang: "en-US", browser: "Edge" },
      ],
      source: {
        text: "Chrome 157, public detector pages, measured once, headed. A real site can score a visit differently",
        link: "the fingerprint bench",
        path: "/docs/browser/benchmarks#fingerprint-and-event-bench",
      },
    },
    captcha: {
      kicker: "captchas",
      title: { before: "Verify you are human?", em: "It ticks the box." },
      body: "With your consent it clicks the Turnstile or hCaptcha checkbox itself, with Chrome's own input. Consent also lets it type one-time codes and make the last click; --last-click true keeps that click yours. With your solver's address and key it answers reCAPTCHA v2, hCaptcha, Turnstile and Friendly Captcha. A block page or a \"verify it's you\" prompt comes to you, in the window.",
      cmd: "turno-browser set work --consent full --last-click true",
      cmdLead: "Consent, and the last click stays yours:",
      link: { text: "Captchas, and what to weigh first", path: "/docs/browser/natural-language-and-captchas#captcha-solving" },
      more: { text: "What consent changes", path: "/docs/browser/policy#consent" },
      figure:
        "A captcha widget that says Verify you are human. The agent's arrow has clicked its checkbox, which shows a check mark. Under it, the three ways a captcha ends: the checkbox clicked, a solver with your key, or you.",
      drawn: {
        widget: "Verify you are human",
        routes: [
          ["the checkbox", "clicked, with your consent"],
          ["an image puzzle", "your solver, with your key"],
          ["a block page", "you, in the window"],
        ],
      },
    },
    lean: {
      kicker: "tokens and time",
      title: { before: "Three pages.", em: "61% fewer tokens." },
      body: "Hacker News, a GitHub repository and a Wikipedia search come to 36,959 tokens whole and 14,547 as your agent gets them. A long article? 849 tokens for its table of contents, then about 2,200 for each part it reads. And the median click on our bench went from 842 to 419 ms.",
      link: { text: "More measurements", path: "#measured" },
      figure:
        "Two bars for the same three pages: whole, 36,959 tokens; as the agent gets them, 14,547, about two fifths as long. A line says a long article of 128,673 tokens opens as a table of contents of 849, then about 2,200 for each part read. Two more bars for the median click: 842 ms before and 419 ms since 0.11.0, half as long.",
      drawn: {
        tokens: "tokens",
        full: "three pages, whole",
        got: "what your agent gets",
        article: "a long article, 128,673 tokens",
        articleToc: "for its table of contents",
        articlePart: "then about 2,200 for each part read",
        click: "median click",
        before: "before",
        now: "since 0.11.0",
      },
      sources: [
        { text: "Tokens measured 2026-11-25", link: "how it was measured", path: "/docs/browser/actions#snapshots" },
        { text: "Click measured 2026-11-30", link: "the post about that wait", path: "/blog/the-wait-after-every-click" },
      ],
    },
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
          { cmd: "turno-browser add work", out: ['identity "work" ready at ~/.local/share/turno/browser/identities/work'] },
          {
            cmd: "turno-browser login work",
            out: [
              'Opening Chrome for identity "work". Sign in to your sites, then close the window to save the session.',
              "Saved. Sites you opened: portal.example.com. The agent starts with the same cookies on them.",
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
            cmd: "turno-browser vault add work portal --url https://portal.example.com/login --totp",
            note: "The password and the one-time secret are asked with hidden prompts.",
          },
          {
            tool: "browser_login",
            out: [
              'Filled the username, password and one-time code of "portal" from the vault of identity "work" on https://portal.example.com. The values are hidden as [vault: ...] in every result.',
            ],
          },
          { cmd: "turno-browser vault passkey add work portal", note: "Add a passkey on the site's security page and the vault keeps it." },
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
            cmd: "turno-browser live work",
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
        note: "When the system reports memory pressure as Chrome starts, low-resource mode turns on by itself: 2 pages, parked after 2 minutes, Chrome closed after 5 idle minutes. A session of five pages used about 875 MB with the defaults and about 385 MB in low-resource mode, with 2 tabs open while the agent worked (2026-11-30).",
        link: { text: "Tabs and lifecycle", path: "/docs/browser/tabs" },
        rows: [
          { tool: "browser_tabs", note: "The agent opens a ninth page. The least recently used one closes, never its current tab." },
          { out: ["parked a tab unused for 5 minutes on about:blank (https://docs.example.com/api); using it again loads that page"] },
          { cmd: "turno-browser set work --tabs-max 12 --tabs-park 10m", note: "Every limit is a setting of the identity." },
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
            cmd: "turno-browser teach work --name submit-timesheet --url https://portal.example.com/timesheet",
            note: "You do the task once and each step is written down. What you type becomes a parameter, and a vault sign-in becomes one browser_login step.",
          },
          {
            cmd: "turno-browser replay work submit-timesheet",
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
      text: "Chrome's memory in a session of five pages: about 875 MB with the defaults and all 5 tabs open; about 385 MB in low-resource mode, which keeps 2 tabs open while the agent works (2026-11-30).",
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
      path: "/docs/browser/benchmarks#turno-browser-0200-against-0190",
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
      figure:
        "Two grids of 45 steps, a row for each of five variants of a form, each row three replays of three steps. Before the check: 45 steps, 3 on the wrong element. With the check: 39 steps reached, 33 on the recorded element, 6 refused, none on the wrong one; a replay stops at a refused step, so 6 steps were not reached.",
      was: "before, 3 wrong",
      now: "with the check, 6 refused, 6 not reached",
      refused: "refused",
      unreached: "not reached",
      unit: "wrong clicks",
      down: "down from 3 in 45 steps",
      text: "A flow of three steps replayed 3 times on each of five variants of a form. Before each step checked its element, 3 of 45 steps hit the wrong element. With the check, 39 steps were reached: 33 on the recorded element, 6 refused, none on the wrong one.",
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
      code: "turno-browser show work",
      after: " prints every value of an identity and where it came from.",
    },
    steer: {
      title: "See it and steer it",
      items: [
        "The agent's cursor, drawn above the page",
        "A notch that says what the agent is doing, with --presence visual",
        "A color on each identity's window and a light around its page",
        "Live view, pause and hand back",
        "A notification when it needs you",
        "In Spanish for a Spanish identity",
      ],
      cmd: "turno-browser live work",
    },
    read: {
      title: "Less to read",
      items: [
        "Compact pages for the model",
        "Up to 20 actions in one call",
        "Steps that end when the page is done",
        "Actions in plain words",
        "Captchas: the box ticked, solved with your solver's key, or handed to you",
      ],
      cmd: "turno-browser set work --settle 100ms",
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
      cmd: "turno-browser set work --browser brave",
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
      cmd: "turno-browser reputation work",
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
      cookieSite: "portal.example.com",
      cookieRows: [
        { name: "session", value: "[masked]", masked: true },
        { name: "csrf_token", value: "[masked]", masked: true },
        { name: "theme", value: "dark" },
      ],
      ship: { from: "laptop", file: "work.session", to: "devbox" },
      term: ["turno-browser export work --out work.session", "turno-browser do work snapshot", "turno-browser doctor"],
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
        "The live view of the identity {identity} while {agent} types into the Hours field of a timesheet: the agent's tab on the left with the field outlined, the step it runs now and the ones before it on the right, and a timeline below with Pause and Hand back.",
      name: "turno live",
      effects: ["Full", "Balanced", "Calm"],
      url: "portal.example.com/timesheet",
      page: "Timesheet",
      sub: "Website redesign, this week",
      project: "Project",
      projectValue: "Website redesign",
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
        { kind: "nav", text: "Open portal.example.com", time: "2 s" },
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
        { kind: "nav", text: "Open portal.example.com", time: "2 s" },
      ],
      waiting: "Waiting for you",
      waitingNote: "The amber card, when a step is yours.",
    },
    teach: {
      figure:
        "The review of a taught sign-in: the Username field asked at each run, the Password field marked as never kept, a click on Login, then Save flow and Discard.",
      name: "turno browser",
      review: "Review portal-sign-in",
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
      { cmd: "turno identity add browser:work", text: "The identity. It prints its mcp.toml block." },
      {
        cmd: "turno browser serve work",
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
        "Set up turno-browser for me. Run `npm install --global turno-browser`. Ask me what to call the identity, then run `turno-browser init --identity <name> --agent <agent> --yes` with your own agent name (for example {agentId}): it creates the identity and registers it with you. In your session it skips the sign-in, so tell me to run `turno-browser login <name>` myself: I sign in by hand. The docs are at https://turno.wimo.dev/llms.txt.",
      copy: "Copy a prompt for your agent",
      copied: "Copied. Paste it into your agent.",
      failed: "Could not copy. Select the prompt above and copy it.",
    },
  },
  closing: {
    title: { before: "Two commands, and ", em: "your agent is signed in." },
    turno: "See turno",
    legal: {
      before:
        "Use it with your own accounts, or with accounts whose owners have authorized you to use them, on sites whose terms allow that automated access, and at a human pace. A company or a program that runs it for its own customers needs each customer's authorization for the accounts and credentials it uses, and is responsible for that authorization and for each site's terms. Do not use it to get around access controls, paywalls or rate limits, to scrape at scale, or to access accounts without their owner's authorization. ",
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
 * Spanish. The metadata is today's Spanish title and description of /browser. Sentences that the
 * old page of /browser already had in Spanish keep its wording. Sample pages
 * (GitHub, Hacker News, portal.example.com), tool results, commands and names stay in English,
 * as the product shows them; turno browser's own words and the page's are in Spanish.
 */
const es: LandingCopy = {
  meta: {
    title: "turno-browser: Un navegador que tus agentes usan con tus cuentas",
    description:
      "Un navegador que tus agentes usan con tus cuentas. Inicia sesión con tus contraseñas, códigos y passkeys sin mostrárselos al modelo, y te deja a ti los clics que importan.",
  },
  hero: {
    label: "turno browser",
    tagline: { before: "Un navegador que tus agentes usan ", em: "con tus cuentas." },
    you: "tú",
    satellites: {
      signed: "github.com",
      vault: "iniciar sesión",
      vaultNote: "desde la bóveda",
      click: "pago",
      clickNote: "tuyo",
      tabs: "8 pestañas",
      replay: "repetir",
    },
    window: {
      otherTabs: ["portal.example.com", "docs.example.com"],
      notch: {
        read: "Leyendo la página",
        login: ["Iniciando sesión", "el agente nunca ve la contraseña"],
        turn: "El último clic es tuyo",
        thinking: "Pensando",
        done: ["Listo", "4 pasos · 6 s"],
      },
      steps: "Pasos",
      pause: "Pausar",
      stepsNote: "Lo que escribe el agente aparece aquí como un número de caracteres.",
      figure:
        "Una ventana de Chrome de la identidad {identity} en {url}, manejada por {agent}. Una muesca oscura cuelga del borde superior de su página y dice: {notch}. Sus pasos están listados en el panel lateral. {say}",
    },
    moments: {
      signed: {
        label: "con sesión",
        tab: "wimo-dev/turno-browser",
        url: "github.com/wimo-dev/turno-browser",
        ask: "Abre el repo de turno en GitHub",
        say: "Ya tenía la sesión iniciada. Las cookies estaban en este perfil.",
        steps: [
          ["browser_navigate", "github.com/wimo-dev/turno-browser"],
          ["browser_snapshot", "con sesión iniciada, sin página de login"],
          ["browser_read", "README.md"],
        ],
      },
      vault: {
        label: "bóveda",
        tab: "Sign in to GitHub",
        url: "github.com/login",
        ask: "Inicia sesión en GitHub por mí",
        say: "Iniciando sesión. Nunca veo la contraseña.",
        steps: [
          ["browser_navigate", "github.com/login"],
          ["browser_login", 'sitio "github", desde la bóveda'],
          ["3 campos llenados", "ocultos como [vault: ...]"],
        ],
      },
      click: {
        label: "tu clic",
        tab: "Invoice 1042",
        url: "portal.example.com/billing",
        ask: "Paga la factura de este mes",
        say: "Este clic paga, así que es tuyo.",
        steps: [
          ["browser_navigate", "portal.example.com/billing"],
          ["browser_snapshot", "un total de $95.50"],
          ["browser_click", "sin clic: es tuyo"],
        ],
      },
      tabs: {
        label: "pestañas",
        tab: "Hacker News",
        url: "news.ycombinator.com",
        ask: "Lee estas ocho páginas",
        say: "Cinco páginas en pausa. Chrome sigue ligero.",
        steps: [
          ["browser_tabs", "8 páginas abiertas"],
          ["5 pestañas en pausa", "sin uso por 5 minutos"],
          ["browser_navigate", "news.ycombinator.com"],
        ],
      },
      replay: {
        label: "repetir",
        tab: "Timesheet",
        url: "portal.example.com/timesheet",
        ask: "Envía el registro de horas de esta semana",
        say: "Corrí tu flujo otra vez, paso a paso.",
        steps: [
          ["browser_replay", "submit-timesheet"],
          ["revisé cada elemento", "igual que al grabarlo"],
          ["4 de 4 pasos", "listo"],
        ],
      },
    },
    scenes: {
      signed: {
        owner: "wimo-dev",
        repo: "turno",
        visibility: "Public",
        status: "con sesión iniciada",
        nav: ["Code", "Issues", "Pull requests", "Releases"],
        files: [
          ["apps", "docs site and landing"],
          ["packages", "turno, browser, core"],
          ["bench", "results, with the method"],
          ["README.md", "Apache-2.0"],
        ],
        note: "La página abre con la sesión iniciada: las cookies ya estaban en el perfil.",
      },
      vault: {
        title: "Sign in to GitHub",
        user: "dev-{identity}",
        fromVault: "desde la bóveda",
        oneTime: "código de un solo uso",
        submit: "Sign in",
        modelLabel: "lo que ve el modelo",
        model: {
          before:
            'Filled the username, password and one-time code of "github" from the vault of identity "{identity}" on https://github.com. The values are hidden as ',
          em: "[vault: ...]",
          after: " in every result.",
        },
      },
      click: {
        warning: "Sin clic. Este clic paga $95.50, así que es tuyo.",
        title: "Invoice 1042",
        lines: [
          ["Team plan, one seat", "$80.00"],
          ["Storage", "$15.50"],
        ],
        total: ["Total", "$95.50"],
        pay: "Pay $95.50",
        note: "el último clic es tuyo",
      },
      tabs: {
        pages: [
          { host: "news.ycombinator.com", state: "la pestaña del agente", kind: "agent" },
          { host: "github.com", state: "activa", kind: "running" },
          { host: "en.wikipedia.org", state: "activa", kind: "running" },
          { host: "docs.example.com", state: "en pausa", kind: "parked" },
          { host: "docs.example.com/api", state: "en pausa", kind: "parked" },
          { host: "portal.example.com", state: "en pausa", kind: "parked" },
          { host: "library.example.org", state: "en pausa", kind: "parked" },
          { host: "example.com", state: "en pausa", kind: "parked" },
        ],
        note: "Máximo 8 páginas. Una que nadie usa pasa a pausa a los 5 minutos, y Chrome se cierra tras 15 minutos sin llamadas. La siguiente llamada lo abre otra vez, con la sesión iniciada.",
      },
      replay: {
        name: "submit-timesheet",
        sub: "un flujo que enseñaste una vez",
        steps: [
          { text: 'browser_login { site: "portal" }', tag: "mismo elemento" },
          { text: "Clic en Timesheet", tag: "mismo elemento" },
          { text: "Escribir en Hours", tag: "parámetro", param: true },
          { text: "Clic en Submit", tag: "mismo elemento" },
        ],
        note: "4 de 4 pasos, cada uno en su elemento grabado. Un paso cuyo elemento cambió se rechaza, nunca recibe el clic.",
      },
    },
    momentsLabel: "El momento que muestra la ventana",
    identitiesLabel: "La identidad",
    install: {
      command: "npm install --global turno-browser",
      copy: "Copiar",
      copied: "Copiado",
      failed: "No se pudo copiar",
      label: "Copiar el comando de instalación",
    },
    docs: "Leer la documentación",
    platforms: "Código abierto · Apache-2.0 · macOS, Linux y Windows · para {agents}",
    and: "y",
  },
  pitch: {
    statements: [
      { line: { before: "Todo agente abre un navegador ", em: "sin nadie con sesión iniciada." }, drawing: "Inicia sesión para continuar" },
      { line: { before: "O renta uno ", em: "en la nube de alguien más." }, drawing: "cobrado por hora" },
      { line: { before: "", em: "Dale al tuyo el que ya tienes." }, drawing: "con sesión iniciada, en tu máquina", accent: true },
    ],
    paragraph:
      "turno browser es un servidor MCP en tu máquina. Maneja el Chrome, Brave o Edge que ya tienes, con un perfil con sesión iniciada por identidad. Inicia sesión con tus contraseñas, códigos y passkeys sin mostrárselos al modelo, y te deja a ti los clics que importan.",
    facts: ["Código abierto, Apache-2.0", "Sin navegador en la nube, sin telemetría", "Sin cuenta, sin registro", "Sin cobro por hora"],
  },
  hands: {
    title: { before: "Dale ", em: "manos", after: " a tu agente." },
    lead: "Leer una página es lo fácil. Para usarla hacen falta manos: un puntero que se mueve como el tuyo, un lugar donde estar, una respuesta cuando la página pregunta si eres humano y páginas ligeras para actuar rápido.",
    input: {
      kicker: "entrada como la de una persona",
      title: { before: "Se mueve como tú.", em: "Escribe como tú." },
      body: "Cuando hace clic o escribe en un sitio, el puntero recorre una curva y un texto corto entra tecla por tecla. Al máximo, el puntero acelera y frena, en un trayecto largo se pasa un poco y corrige, y la escritura deja pausas más largas entre palabras. Elige el nivel por su cuenta: al máximo en páginas de inicio de sesión, pago y compra, más ligero en el resto.",
      facts: [
        ["4 a 8%", "más largo que la línea recta, en un solo arco"],
        ["40 a 90 ms", "con el botón presionado"],
        ["80 caracteres", "tecla por tecla fuera de un cuadro de búsqueda simple; un texto más largo entra de una vez"],
        ["La entrada de Chrome", "por ahí pasa cada evento"],
      ],
      cmd: "turno-browser set work --humanize full",
      cmdLead: "Al máximo en todas las páginas:",
      link: { text: "Cómo se mueve y escribe", path: "/docs/browser/actions#human-like-input" },
      figure:
        "El camino de un puntero hasta un botón Enviar: una curva que se pasa un poco del botón y vuelve a él. Debajo, una línea de texto escrita tecla por tecla, con espacios más anchos entre palabras.",
      drawn: { target: "Enviar", field: "Notas", typed: "listo para revisar", overshoot: "se pasa y corrige", keys: "tecla por tecla" },
    },
    place: {
      kicker: "stealth",
      title: { before: "Otra ciudad. Otro navegador.", em: "Las mismas manos." },
      body: "Dale a cada identidad su propio proxy, ubicación, zona horaria e idioma, y elige el navegador en el que abre: Chrome, Brave, Edge o Chromium. O Camoufox, una compilación de Firefox hecha por terceros, con todo menos la ubicación. Lo que configuras se mantiene igual de una sesión a la siguiente.",
      facts: [
        ["0 de 31", "pruebas fallidas en Sannysoft"],
        ["0%", "headless en CreepJS"],
        ["16 de 16", "superadas en rebrowser"],
        ["Idénticos", "JA4 y HTTP/2, a los de un Chrome normal"],
      ],
      cmd: "turno-browser set work --timezone Europe/Madrid",
      cmdLead: "Una zona horaria, por ejemplo:",
      link: { text: "Las identidades y sus ajustes", path: "/docs/browser/identities#settings-that-do-not-change" },
      figure:
        "Tres identidades, cada una con su orbe, una ciudad, una zona horaria, un idioma y un navegador: work en Madrid con Chrome, personal en Tokio con Brave, client en Nueva York con Edge. La flecha del mismo agente pasa de una a la siguiente.",
      drawn: [
        { city: "Madrid", zone: "Europe/Madrid", lang: "es-ES", browser: "Chrome" },
        { city: "Tokio", zone: "Asia/Tokyo", lang: "ja-JP", browser: "Brave" },
        { city: "Nueva York", zone: "America/New_York", lang: "en-US", browser: "Edge" },
      ],
      source: {
        text: "Chrome 157, páginas públicas de detección, medido una vez, con ventana. Un sitio real puede evaluar una visita de otra forma",
        link: "la medición de huella del navegador",
        path: "/docs/browser/benchmarks#fingerprint-and-event-bench",
      },
    },
    captcha: {
      kicker: "captchas",
      title: { before: "«Verifica que eres humano».", em: "Tu agente marca la casilla." },
      body: "Con tu consentimiento, tu agente marca él mismo la casilla de Turnstile o hCaptcha, con la entrada propia de Chrome. El consentimiento también le deja escribir códigos de un solo uso y dar el último clic; con --last-click true ese clic sigue siendo tuyo. Con la dirección y la clave de tu solver responde reCAPTCHA v2, hCaptcha, Turnstile y Friendly Captcha. Una página de bloqueo o un aviso de «verifica que eres tú» te llega a ti, en la ventana.",
      cmd: "turno-browser set work --consent full --last-click true",
      cmdLead: "Consentimiento, y el último clic sigue siendo tuyo:",
      link: { text: "Captchas, y qué considerar antes", path: "/docs/browser/natural-language-and-captchas#captcha-solving" },
      more: { text: "Qué cambia el consentimiento", path: "/docs/browser/policy#consent" },
      figure:
        "Un widget de captcha que dice Verifica que eres humano. La flecha del agente hizo clic en su casilla, que muestra una marca. Debajo, las tres formas en que termina un captcha: la casilla marcada, un solver con tu clave, o tú.",
      drawn: {
        widget: "Verifica que eres humano",
        routes: [
          ["la casilla", "marcada, con tu consentimiento"],
          ["un reto de imágenes", "tu solver, con tu clave"],
          ["una página de bloqueo", "tú, en la ventana"],
        ],
      },
    },
    lean: {
      kicker: "tokens y tiempo",
      title: { before: "Tres páginas.", em: "61% menos tokens." },
      body: "Las páginas de Hacker News, un repositorio de GitHub y una búsqueda en Wikipedia suman 36,959 tokens enteras, y 14,547 como las recibe tu agente. ¿Un artículo largo? 849 tokens por su índice y luego unos 2,200 por cada parte que lee. Y en nuestras mediciones la mediana de un clic pasó de 842 a 419 ms.",
      link: { text: "Más mediciones", path: "#measured" },
      figure:
        "Dos barras para las mismas tres páginas: enteras, 36,959 tokens; como las recibe el agente, 14,547, unas dos quintas partes del largo. Una línea dice que un artículo largo de 128,673 tokens se abre como un índice de 849, y luego unos 2,200 por cada parte leída. Otras dos barras para la mediana de un clic: 842 ms antes y 419 ms desde la 0.11.0, la mitad del largo.",
      drawn: {
        tokens: "tokens",
        full: "tres páginas, enteras",
        got: "lo que recibe tu agente",
        article: "un artículo largo, 128,673 tokens",
        articleToc: "por su índice",
        articlePart: "luego unos 2,200 por cada parte leída",
        click: "mediana de un clic",
        before: "antes",
        now: "desde la 0.11.0",
      },
      sources: [
        { text: "Tokens medidos el 2026-11-25", link: "cómo se midió", path: "/docs/browser/actions#snapshots" },
        { text: "Clic medido el 2026-11-30", link: "el artículo sobre esa espera", path: "/blog/the-wait-after-every-click" },
      ],
    },
  },
  problems: {
    title: { before: "Empieza por ", em: "tu problema." },
    lead: "Cinco cosas salen mal cuando un agente tiene un navegador. Elige la tuya y mira qué hace turno browser al respecto.",
    label: "Problemas",
    pay: "Pay",
    tool: "tool",
    items: {
      identities: {
        name: "identidades",
        problem: "Mi agente abre un navegador sin mi sesión",
        kicker: "un perfil por identidad",
        title: { before: "Con la sesión iniciada ", em: "antes de que llegue el agente." },
        body: "Cada identidad es un perfil real de Chrome en tu máquina. Inicias sesión a mano una vez y las cookies se quedan ahí. Después el agente abre ese mismo navegador y sigue donde lo dejaste.",
        note: "El perfil guarda cookies vivas. Trata su carpeta como credenciales.",
        link: { text: "Identidades y ajustes", path: "/docs/browser/identities" },
        rows: [
          { cmd: "turno-browser add work", out: ['identity "work" ready at ~/.local/share/turno/browser/identities/work'] },
          {
            cmd: "turno-browser login work",
            out: [
              'Opening Chrome for identity "work". Sign in to your sites, then close the window to save the session.',
              "Saved. Sites you opened: portal.example.com. The agent starts with the same cookies on them.",
            ],
          },
          { tool: "browser_navigate", note: "El agente abre el sitio en ese perfil, con la sesión ya iniciada." },
        ],
      },
      vault: {
        name: "bóveda",
        problem: "No quiero que un modelo vea mis contraseñas",
        kicker: "contraseñas, códigos y passkeys fuera del modelo",
        title: { before: "El modelo ", em: "nunca ve", after: " tus contraseñas." },
        body: "Una identidad guarda por sitio un usuario, una contraseña, el secreto de un código de un solo uso y passkeys, en el llavero de tu sistema. El agente pide iniciar sesión por el nombre del sitio. La herramienta llena el formulario o responde a la solicitud de passkey, solo en las direcciones de ese sitio, y oculta cada valor en los resultados que siguen.",
        note: "Una contraseña o un código que escribas tú tampoco llega al modelo: en el snapshot aparece [sensitive field]. Si una página pide una passkey que la bóveda no tiene, el navegador pasa a ti, para Touch ID, tu teléfono o una llave de seguridad.",
        link: { text: "Bóveda y passkeys", path: "/docs/browser/vault" },
        rows: [
          {
            cmd: "turno-browser vault add work portal --url https://portal.example.com/login --totp",
            note: "La contraseña y el secreto del código se piden sin mostrarse en pantalla.",
          },
          {
            tool: "browser_login",
            out: [
              'Filled the username, password and one-time code of "portal" from the vault of identity "work" on https://portal.example.com. The values are hidden as [vault: ...] in every result.',
            ],
          },
          { cmd: "turno-browser vault passkey add work portal", note: "Agrega una passkey en la página de seguridad del sitio y la bóveda la guarda." },
          { tool: 'browser_login { method: "passkey" }', note: "El resultado nombra la passkey por su etiqueta y nunca lleva una clave." },
        ],
      },
      control: {
        name: "tu clic",
        problem: "Quiero hacer yo los clics que pagan o envían",
        kicker: "una persona en el proceso",
        title: { before: "Los pasos que te tocan ", em: "siguen siendo tuyos." },
        body: "El agente trabaja en una ventana que puedes ver, con sus pasos listados junto a la página. Cuando llega a un paso que solo tú puedes hacer, te pasa el navegador. Cuando un clic pagaría, enviaría, publicaría o borraría algo, se detiene y el clic es tuyo. Y puedes tomar el control cuando quieras.",
        note: "Los pasos intermedios, como Agregar al carrito o Continuar al pago, nunca cuentan como el último clic. Con el consentimiento, que solo tú activas desde tu propia terminal, el agente hace el último clic él mismo en tus propias cuentas.",
        link: { text: "Vista en vivo y tomar el control", path: "/docs/browser/live-view" },
        rows: [
          {
            tool: "browser_request_human",
            note: "Una contraseña, un captcha o un segundo factor: la pestaña pasa al frente con la instrucción y un botón de listo. El agente se entera de que terminaste, nunca de lo que escribiste.",
          },
          {
            tool: "browser_click",
            note: "Un clic que haría un pedido, un pago, enviaría un mensaje o dinero, publicaría algo o confirmaría un borrado no se hace. El agente te lo pide, y el aviso dice qué hace el clic, tomado de la página.",
          },
          {
            cmd: "turno-browser live work",
            note: "Abre la vista en vivo junto a la ventana del agente. Haz clic o escribe ahí y el agente espera. El navegador vuelve a él 5 segundos después de tu última acción, y se le dice qué cambió.",
          },
        ],
      },
      tabs: {
        name: "pestañas",
        problem: "Un navegador abierto se come mi máquina",
        kicker: "un navegador que limpia solo",
        title: { before: "Abierto por horas, ", em: "sigue ligero." },
        body: "Un agente que navega una hora deja decenas de páginas abiertas. turno browser les pone un tope, pausa las que nadie usa y cierra Chrome cuando ningún agente lo llama. La siguiente llamada lo abre otra vez con el mismo perfil.",
        note: "Cuando el sistema reporta presión de memoria al arrancar Chrome, el modo de pocos recursos se activa solo: 2 páginas, en pausa a los 2 minutos, Chrome cerrado tras 5 minutos sin llamadas. Una sesión de cinco páginas usó unos 875 MB con los valores por defecto y unos 385 MB en modo de pocos recursos, con 2 pestañas abiertas mientras el agente trabajaba (2026-11-30).",
        link: { text: "Pestañas y ciclo de vida", path: "/docs/browser/tabs" },
        rows: [
          { tool: "browser_tabs", note: "El agente abre una novena página. Se cierra la que lleva más tiempo sin usarse, nunca su pestaña actual." },
          { out: ["parked a tab unused for 5 minutes on about:blank (https://docs.example.com/api); using it again loads that page"] },
          { cmd: "turno-browser set work --tabs-max 12 --tabs-park 10m", note: "Cada límite es un ajuste de la identidad." },
        ],
      },
      replay: {
        name: "repetir",
        problem: "Mi agente vuelve a descifrar la misma página cada vez",
        kicker: "flujos, modo enseñar y repetición",
        title: { before: "Muéstraselo una vez, ", em: "y lo repite." },
        body: "Cada sesión que corre el agente se guarda como un flujo, y tú puedes enseñarle uno haciendo la tarea una vez en la ventana de la identidad. Una repetición corre los pasos sin tener que entender la página otra vez, y cada paso revisa que actúa sobre el mismo elemento con el que se grabó.",
        note: "Nunca se guarda una contraseña ni un código de un solo uso. Un parámetro sensible nunca va como valor en la línea de comandos: sale del llavero o de una pregunta oculta.",
        link: { text: "Flujos y repetición", path: "/docs/browser/flows" },
        rows: [
          {
            cmd: "turno-browser teach work --name submit-timesheet --url https://portal.example.com/timesheet",
            note: "Haces la tarea una vez y cada paso queda escrito. Lo que escribes se vuelve un parámetro, y un inicio de sesión de la bóveda se vuelve un solo paso browser_login.",
          },
          {
            cmd: "turno-browser replay work submit-timesheet",
            note: "Corre los pasos en el Chrome de la identidad, sin agente. El agente corre el mismo flujo con browser_replay.",
          },
          {
            err: 'stopped before step 4: its name is "Delete timesheet", not "Submit"',
            note: "Cuando el elemento es otro, la repetición se detiene en lugar de hacer clic, dice qué cambió y devuelve un snapshot nuevo.",
          },
        ],
      },
    },
  },
  measured: {
    title: { before: "Más ligero para tu máquina.", em: "Más ligero para tu modelo." },
    lead: "La misma tarea, hecha de dos formas y medida. Cada cifra lleva su fecha y la página que dice cómo se tomó.",
    measured: "Medido el {date}",
    memory: {
      kind: "memoria",
      date: "2026-11-30",
      how: "cómo",
      path: "/docs/browser/tabs#what-it-saves",
      figure:
        "Dos barras de 35 bloques de 25 MB cada una. Con los valores por defecto, los 35 están en uso. En modo de pocos recursos, unos 15.",
      was: "valores por defecto de Chrome",
      now: "modo de pocos recursos, mientras el agente trabaja",
      unit: "MB",
      down: "bajó de 875 MB",
      text: "La memoria de Chrome en una sesión de cinco páginas: unos 875 MB con los valores por defecto y las 5 pestañas abiertas; unos 385 MB en modo de pocos recursos, que deja 2 pestañas abiertas mientras el agente trabaja (2026-11-30).",
    },
    tokens: {
      kind: "tokens",
      date: "2026-11-25",
      how: "cómo",
      path: "/docs/browser/actions#snapshots",
      figure:
        "Un snapshot de una página dibujado como 32 líneas. Se queda cerca de un tercio: lo que un agente puede usar para actuar o necesita leer.",
      unit: "tokens",
      down: "bajó de 12,238",
      text: "Un snapshot de la portada de Hacker News, completo y compacto. Cada elemento sobre el que el agente puede actuar conservó su referencia.",
    },
    time: {
      kind: "tiempo",
      date: "2026-12-19",
      how: "la corrida",
      path: "/docs/browser/benchmarks#turno-browser-0200-against-0190",
      figure:
        "Dos barras con el tiempo de las mismas once tareas. La barra de 0.20.0 termina en unas cuatro quintas partes de la barra de 0.19.0.",
      was: "0.19.0",
      wasValue: "16,969 ms",
      now: "0.20.0",
      nowValue: "13,676 ms",
      gap: "3.3 s",
      unit: "ms",
      down: "bajó de 16,969",
      text: "Las once tareas de la suite de evaluación con 0.19.0 y con 0.20.0, mediana de tres rondas. Todas las tareas pasaron con las dos.",
    },
    replay: {
      kind: "repetición",
      date: "2026-11-30",
      how: "cómo",
      path: "/docs/browser/flows#the-element-must-be-the-same-one",
      figure:
        "Dos cuadrículas de 45 pasos, una fila por cada una de cinco variantes de un formulario, cada fila con tres repeticiones de tres pasos. Antes de la revisión: 45 pasos, 3 en el elemento equivocado. Con la revisión: 39 pasos alcanzados, 33 en el elemento grabado, 6 rechazados y ninguno en el equivocado; una repetición se detiene en un paso rechazado, así que 6 pasos no se alcanzaron.",
      was: "antes, 3 errados",
      now: "con la revisión, 6 rechazados, 6 no alcanzados",
      refused: "rechazado",
      unreached: "no alcanzado",
      unit: "clics errados",
      down: "bajó de 3 en 45 pasos",
      text: "Un flujo de tres pasos repetido 3 veces en cada una de cinco variantes de un formulario. Antes de que cada paso revisara su elemento, 3 de 45 pasos dieron en el elemento equivocado. Con la revisión se alcanzaron 39 pasos: 33 en el elemento grabado, 6 rechazados y ninguno en el equivocado.",
    },
  },
  compare: {
    title: { before: "La capa", em: "encima del driver." },
    lead: "Un driver mueve el navegador. turno browser decide qué navegador es, de quién es la sesión que lleva, qué secretos llegan a la página y nunca a un resultado, qué clics te esperan y cuánto tiempo sigue abierto. Debajo está Playwright.",
    way: [
      { lead: "Tu agente pide.", before: "Una llamada de herramienta como ", code: "browser_click", after: ", por MCP." },
      { lead: "turno browser decide.", before: "De quién es el perfil con sesión iniciada, si la política permite el sitio y si este clic es tuyo." },
      { lead: "El driver actúa.", before: "Playwright mueve el Chrome, Brave o Edge que ya tienes." },
    ],
    figure:
      "Cuatro capas, de arriba abajo: tus agentes ({agents}), turno browser con sus diez partes, el driver Playwright y el navegador: Chrome, Brave o Edge. Una llamada viaja de la capa de arriba a la de abajo.",
    agents: "tus agentes",
    core: "turno browser",
    driver: "el driver",
    browser: "el navegador",
    hops: ["MCP · browser_click", "permitido · el clic", "perfil con sesión iniciada"],
    parts: [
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
    head: ["junto a las herramientas que conoces", "dónde corre el navegador", "las contraseñas y el modelo", "abierto en una laptop", "licencia y costo"],
    rows: [
      {
        name: "turno browser",
        cells: [
          "Tu máquina: tu Chrome instalado, un perfil persistente por identidad.",
          "Una bóveda por identidad en el almacén de secretos del sistema. El agente nunca ve los valores, y se ocultan en los resultados que siguen.",
          "Chrome se cierra tras 15 minutos sin llamadas. Máximo 8 páginas, las que no se usan quedan en pausa.",
          "Apache-2.0, gratis.",
        ],
      },
      {
        name: "Playwright MCP",
        logo: "playwright.png",
        cells: [
          "Tu máquina: Chrome, Firefox, WebKit o Edge.",
          "Un archivo de secretos cuyos valores se reemplazan en las respuestas de las herramientas. Su documentación lo llama una comodidad, no una función de seguridad.",
          "Sin ventana, se cierra tras una hora sin llamadas. Un navegador con ventana sigue abierto salvo que lo configures.",
          "Apache-2.0, gratis.",
        ],
      },
      {
        name: "chrome-devtools-mcp",
        logo: "chrome-devtools.png",
        cells: [
          "Tu máquina: Chrome o Chrome for Testing.",
          "Su documentación dice que expone el contenido del navegador al cliente MCP.",
          "Arranca el navegador solo cuando una herramienta lo necesita.",
          "Apache-2.0, gratis. Manda estadísticas de uso a Google salvo que lo desactives.",
        ],
      },
      {
        name: "browser-use",
        logo: "browser-use.png",
        cells: [
          "Browser Use Cloud por defecto, o un Chrome o Chromium local.",
          "El modelo escribe un secreto por su nombre y el valor se oculta. Su documentación dice que esto no es un sandbox.",
          "En su nube, el navegador no ocupa memoria en tu máquina.",
          "Biblioteca MIT. Los modelos y los navegadores en la nube se cobran por uso.",
        ],
      },
      {
        name: "Stagehand",
        logo: "browserbase.png",
        cells: [
          "Un Chrome local, o Browserbase.",
          "Tu código llena las credenciales, así que los valores nunca llegan al modelo.",
          "En Browserbase, el navegador no ocupa memoria en tu máquina.",
          "MIT. Sus acciones llaman a un modelo que tú pagas.",
        ],
      },
      {
        name: "Steel",
        logo: "steel.png",
        cells: [
          "Steel Cloud, o en tu propio servidor con Docker o Node.",
          "Su servidor MCP le pasa el navegador a una persona en un inicio de sesión y oculta las credenciales.",
          "En su nube, el navegador no ocupa memoria en tu máquina.",
          "Apache-2.0. Steel Cloud empieza con créditos gratis, luego se cobra por uso.",
        ],
      },
      {
        name: "Browserbase",
        logo: "browserbase.png",
        cells: [
          "La nube de Browserbase.",
          "Una integración con 1Password llena un inicio de sesión que el usuario aprueba.",
          "En su nube, el navegador no ocupa memoria en tu máquina.",
          "Alojado: un plan gratis, luego se cobra por hora de navegador.",
        ],
      },
      {
        name: "agent-browser",
        logo: "vercel-labs.png",
        cells: [
          "Tu máquina, o un proveedor en la nube.",
          "Una bóveda de autenticación cifrada. Su documentación dice que las contraseñas en ella nunca llegan al contexto del modelo.",
          "Un navegador sin ventana se cierra tras una hora sin comandos.",
          "Apache-2.0, gratis.",
        ],
      },
    ],
    note: {
      before:
        "Cada afirmación sobre otro proyecto sale de su propia documentación o repositorio, revisada el 2026-11-19. Los proyectos cambian rápido, así que revisa los suyos antes de decidir. turno browser no corre en la nube, no tiene SDK y no hace perfilado de rendimiento: ",
      link: "la comparación completa dice cuándo conviene cada uno",
      after: ". Los nombres y las marcas pertenecen a sus proyectos.",
    },
    notePath: "/docs/browser/alternatives",
  },
  box: {
    title: { before: "Todo lo demás", em: "viene incluido." },
    lead: {
      before: "Funciona en cuanto lo instalas, y cada ajuste es un comando. ",
      code: "turno-browser show work",
      after: " imprime cada valor de una identidad y de dónde viene.",
    },
    steer: {
      title: "Míralo y guíalo",
      items: [
        "El cursor del agente, dibujado encima de la página",
        "Una muesca que dice qué está haciendo el agente, con --presence visual",
        "Un color en la ventana de cada identidad y una luz alrededor de su página",
        "Vista en vivo, pausar y devolver el control",
        "Una notificación cuando te necesita",
        "En español para una identidad en español",
      ],
      cmd: "turno-browser live work",
    },
    read: {
      title: "Menos que leer",
      items: [
        "Páginas compactas para el modelo",
        "Hasta 20 acciones en una llamada",
        "Pasos que terminan cuando la página acabó",
        "Acciones en lenguaje natural",
        "Captchas: marca la casilla, los resuelve tu solver con tu clave, o te llegan a ti",
      ],
      cmd: "turno-browser set work --settle 100ms",
    },
    browser: {
      title: "El navegador que quieras",
      items: [
        "Chrome, Brave o Edge",
        "Conéctalo a tu propio Chrome",
        "Modo lectura en Lightpanda",
        "Camoufox",
        "Un proxy y una geolocalización por identidad",
        "Tus propias extensiones",
        "Páginas más ligeras",
        "Entrada como la de una persona",
      ],
      cmd: "turno-browser set work --browser brave",
    },
    accounts: {
      title: "Tus cuentas siguen siendo tuyas",
      items: [
        "Varios agentes, un navegador",
        "Cookies y almacenamiento, sesiones ocultas",
        "Tus passkeys salen cuando tú lo decides",
        "Una política que ninguna herramienta del agente puede cambiar",
        "Consentimiento, en tus propias cuentas",
        "Sabe cuándo venció una sesión",
        "Un ritmo para tus propias sesiones en un sitio",
      ],
      cmd: "turno-browser reputation work",
    },
    move: {
      title: "Muévelo, automatízalo",
      items: [
        "Lleva una sesión a otra máquina",
        "Manéjalo desde la terminal",
        "doctor, status y show",
        "El tráfico de la sesión y una página, guardados",
        "Reescribe las solicitudes de una página",
        "Grabaciones",
        "Se configura con un script, se quita limpio",
      ],
    },
    drawn: {
      timesheet: "Timesheet",
      toastTitle: "turno browser",
      toast: "El agente te espera",
      pause: "Pausar",
      handBack: "Devolver el control",
      batch: "browser_batch",
      oneCall: "una llamada",
      network: ["proxy.example.com:8080", "48.86, 2.35", "es-MX"],
      cookies: "cookies",
      cookieSite: "portal.example.com",
      cookieRows: [
        { name: "session", value: "[masked]", masked: true },
        { name: "csrf_token", value: "[masked]", masked: true },
        { name: "theme", value: "dark" },
      ],
      ship: { from: "laptop", file: "work.session", to: "devbox" },
      term: ["turno-browser export work --out work.session", "turno-browser do work snapshot", "turno-browser doctor"],
    },
    foot: { before: "Sin cuenta, sin servidor propio y sin telemetría. ", link: "Qué sale de tu máquina, y qué nunca", after: "." },
    footPath: "/docs/browser/what-leaves-your-machine",
  },
  watch: {
    title: { before: "Míralo trabajar. ", em: "Entra", after: " cuando quieras." },
    lead: "La vista en vivo que abres desde otra ventana, el panel lateral en la propia ventana del agente y la revisión de una tarea que enseñaste. Dibujados aquí con el estilo de la página: la documentación muestra las pantallas reales.",
    typing: "Escribiendo",
    pause: "Pausar",
    handBack: "Devolver el control",
    now: "ahora",
    steps: "pasos",
    live: {
      figure:
        "La vista en vivo de la identidad {identity} mientras {agent} escribe en el campo Hours de un timesheet: la pestaña del agente a la izquierda con el campo resaltado, el paso que corre ahora y los anteriores a la derecha, y abajo una línea de tiempo con Pausar y Devolver el control.",
      name: "turno live",
      effects: ["Full", "Balanced", "Calm"],
      url: "portal.example.com/timesheet",
      page: "Timesheet",
      sub: "Website redesign, this week",
      project: "Project",
      projectValue: "Website redesign",
      hours: "Hours",
      typeInto: "Escribir en",
      notes: "Notes",
      submit: "Submit",
      draft: "Save draft",
      legend: ["escribir", "clic", "leer", "navegar"],
      legendNote: "un color por tipo de acción",
      nowStep: "Escribir en Hours",
      typed: "2 caracteres escritos",
      rows: [
        { kind: "type", text: "Escribir en", time: "3 s" },
        { kind: "think", text: "Pensó por 3 s", time: "" },
        { kind: "click", text: "Clic", time: "2 s" },
        { kind: "read", text: "Leer la página", time: "0.1 s" },
        { kind: "nav", text: "Abrir portal.example.com", time: "2 s" },
      ],
      time: "00:10",
      caption: {
        strong: "La vista en vivo.",
        text: " La pestaña del agente con cada acción dibujada en su color, la línea de tiempo de sus pasos, Pausar y Devolver el control. ",
        link: "La vista en vivo, y una corrida grabada",
        path: "/docs/browser/live-view#the-live-view",
      },
    },
    side: {
      figure:
        "El panel lateral mientras el agente inicia sesión: el paso que corre ahora, Pausar y Devolver el control, los pasos anteriores y una tarjeta ámbar para cuando te espera.",
      name: "turno browser",
      liveView: "Vista en vivo",
      nowStep: "Escribir en Username",
      typed: "13 caracteres escritos",
      rows: [
        { kind: "read", text: "Leer la página", time: "0.0 s" },
        { kind: "read", text: "Ubicar un elemento", time: "0.0 s" },
        { kind: "read", text: "Leer la página", time: "0.0 s" },
        { kind: "nav", text: "Abrir portal.example.com", time: "2 s" },
      ],
      waiting: "Te está esperando",
      waitingNote: "La tarjeta ámbar, cuando un paso es tuyo.",
    },
    teach: {
      figure:
        "La revisión de un inicio de sesión enseñado: el campo Username que se pide en cada corrida, el campo Password marcado como nunca guardado, un clic en Login, y luego Guardar flujo y Descartar.",
      name: "turno browser",
      review: "Revisar portal-sign-in",
      note: "Cambia el nombre de un paso, elige cómo se guarda cada valor y luego guarda. Los valores que escribiste nunca se muestran aquí.",
      username: "Escribir en Username",
      typed: "13 caracteres escritos",
      keep: "Preguntar en cada corrida, con el valor escrito por defecto",
      password: "Escribir en Password",
      never: "Nunca se guarda: se pide en cada corrida",
      click: "Clic en Login",
      save: "Guardar flujo",
      discard: "Descartar",
    },
    texts: [
      {
        title: { before: "El panel lateral, ", em: "en la propia ventana del agente." },
        body: "El paso que corre ahora, los anteriores y una tarjeta ámbar cuando te espera. No hay nada que abrir.",
        link: "El panel lateral",
        path: "/docs/browser/live-view#the-side-panel-in-the-agents-window",
      },
      {
        title: { before: "La revisión del modo enseñar, ", em: "antes de guardar nada." },
        body: "Lo que escribiste solo aparece como su longitud, y la contraseña nunca se guarda.",
        link: "Modo enseñar",
        path: "/docs/browser/teach-mode",
      },
    ],
  },
  install: {
    title: { before: "En tu máquina ", em: "con dos comandos." },
    ways: "Dos formas de empezar",
    alone: "Por su cuenta",
    turno: "Con turno",
    aloneSteps: [
      {
        cmd: "npm install --global turno-browser",
        text: "El paquete y su comando. En Windows se instala igual, sin permisos de administrador.",
      },
      {
        cmd: "turno-browser init",
        text: "Pregunta un nombre para la identidad, abre Chrome para que inicies sesión a mano y la registra con tu agente, o imprime el bloque para pegar.",
      },
    ],
    turnoSteps: [
      { cmd: "npm install --global turno-cli turno-browser", text: "Los dos paquetes." },
      { cmd: "turno identity add browser:work", text: "La identidad. Imprime su bloque de mcp.toml." },
      {
        cmd: "turno browser serve work",
        text: "Escribe el bloque en mcp.toml y sincroniza, para que cada sesión llegue a ella. El gateway de turno corre un solo servidor de navegador para todas las sesiones de todos los agentes, y lo detiene cuando nadie lo usa.",
      },
    ],
    noNode: "¿Sin Node en la máquina? Un ejecutable independiente",
    noNodePath: "/docs/browser/get-started#install-without-node",
    setsUp: "se configura para",
    anyClient: "cualquier cliente MCP",
    agent: {
      title: "O deja que tu agente lo haga.",
      shown:
        "Configura turno-browser por mí. Corre `npm install --global turno-browser`. Pregúntame cómo llamar a la identidad, luego corre `turno-browser init --identity <nombre> --agent <agente> --yes` con el nombre de tu agente: crea la identidad y la registra contigo. En tu sesión se salta el inicio de sesión, así que dime que corra yo mismo `turno-browser login <nombre>`: inicio sesión a mano.",
      prompt:
        "Configura turno-browser por mí. Corre `npm install --global turno-browser`. Pregúntame cómo llamar a la identidad, luego corre `turno-browser init --identity <nombre> --agent <agente> --yes` con el nombre de tu agente (por ejemplo {agentId}): crea la identidad y la registra contigo. En tu sesión se salta el inicio de sesión, así que dime que corra yo mismo `turno-browser login <nombre>`: inicio sesión a mano. La documentación está en https://turno.wimo.dev/llms.txt.",
      copy: "Copiar una instrucción para tu agente",
      copied: "Copiado. Pégalo en tu agente.",
      failed: "No se pudo copiar. Selecciona la instrucción de arriba y cópiala.",
    },
  },
  closing: {
    title: { before: "Dos comandos, y ", em: "tu agente ya tiene tu sesión." },
    turno: "Ver turno",
    legal: {
      before:
        "Úsalo con tus propias cuentas, o con cuentas cuyos dueños te autorizaron a usarlas, en sitios cuyos términos permitan ese acceso automatizado, y a ritmo humano. Una empresa o un programa que lo use para sus propios clientes necesita la autorización de cada cliente para las cuentas y credenciales que usa, y responde por esa autorización y por los términos de cada sitio. No lo uses para sortear controles de acceso, muros de pago o límites, para extraer datos a gran escala, ni para entrar a cuentas sin la autorización de su dueño. ",
      link: "Leer la nota completa",
      after: ".",
    },
    legalPath: "/docs/browser/natural-language-and-captchas#acceptable-use",
    parked: {
      drawing: "en pausa",
      text: { before: "turno browser es parte de ", link: "turno", after: ". Nadie está llamando a este, así que está en pausa." },
    },
  },
};

type Lang = "en" | "es";

function asLang(lang: string): Lang {
  return lang === "es" ? "es" : "en";
}

const COPY: Record<Lang, LandingCopy> = { en, es };

export function landingCopy(lang: string): LandingCopy {
  return COPY[asLang(lang)];
}
