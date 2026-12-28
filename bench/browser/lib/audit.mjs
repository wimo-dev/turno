// Matches the tool calls of a run with the input events the fixture pages recorded (see
// RECORDER in fixtures.mjs). Pure functions, so the unit tests feed them synthetic runs.
//
// Each action call (click, type, fill a form, select) owns the events from its start until the
// next call starts. An action is:
//   ok       every event it caused landed on an element the call named
//   wrong    an event landed on an element the call did not name (the wrong-element rate)
//   none     the call succeeded and no input event reached the page
//   refused  the call returned an error (Playwright refused it, for example a covered button)
//   unnamed  the call named its element by selector or text that no snapshot showed: not checked
//
// A batch call (turno-browser's browser_batch, Public Browser's run_plan) is one step of kind
// `batch`: `kinds` are its action steps' kinds and `n` their number, so it counts as that many
// actions, and as one wrong action when any of its events strays.
//
// A step's `kind` names the action in turno-browser's words when the server under test calls
// it something else (bench:compare: Chrome DevTools MCP's `click` is a `browser_click`).

/** The input events each action tool causes on its target. */
const LANDING = {
  browser_click: ["pointerdown", "click"],
  browser_type: ["input", "keydown"],
  browser_fill_form: ["pointerdown", "click", "input", "change", "keydown"],
  browser_select_option: ["input", "change"],
};

const norm = (s) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * The events of step `i`: from its start to the next step's start. The page and the suite read
 * the same clock, and a call cannot cause an event before it starts, so there is no slack: an
 * event in the last millisecond of the previous call belongs to that call.
 */
function eventsOf(steps, i, events) {
  const to = i + 1 < steps.length ? steps[i + 1].start : steps[i].end + 2000;
  return events.filter((e) => e.t >= steps[i].start && e.t < to);
}

/** One outcome per action step of a run. */
export function auditActions(steps, events) {
  const out = [];
  for (const [i, s] of steps.entries()) {
    const kind = s.kind ?? s.tool;
    const landing = kind === "batch" ? [...new Set((s.kinds ?? []).flatMap((k) => LANDING[k] ?? []))] : LANDING[kind];
    if (!s.intents || !landing?.length) continue;
    const n = s.count ?? 1;
    if (s.error) {
      out.push({ step: i, tool: s.tool, outcome: "refused", n });
      continue;
    }
    const wanted = new Set(s.intents.map((x) => norm(x.name)).filter(Boolean));
    // A call that names its element by selector or text, not by a ref of a snapshot, gives no
    // name to check the events against: it is not counted either way.
    if (!wanted.size) {
      out.push({ step: i, tool: s.tool, outcome: "unnamed", n });
      continue;
    }
    const landed = eventsOf(steps, i, events).filter((e) => landing.includes(e.type));
    if (!landed.length) {
      out.push({ step: i, tool: s.tool, outcome: "none", n });
      continue;
    }
    const stray = landed.filter((e) => !(e.names ?? []).some((n) => wanted.has(norm(n))));
    out.push(
      stray.length
        ? {
            step: i,
            tool: s.tool,
            outcome: "wrong",
            n,
            wanted: s.intents.map((x) => x.name),
            landed: [...new Set(stray.map((e) => e.names?.[0] ?? e.tag))],
          }
        : { step: i, tool: s.tool, outcome: "ok", n },
    );
  }
  return out;
}

/**
 * How each successful click's time splits around its input events, from the page's own clock:
 * `beforeMs` from the call to the press (finding the element, waiting for it to be actionable,
 * scrolling, moving the pointer), `inputMs` from the press to the click event, and `afterMs` from
 * the click event to the result (the settle wait, any wait for the requests the click started,
 * and the result itself). `requests` tells whether the click made the page send a request.
 */
export function clickTimings(steps, events, requests = []) {
  const out = [];
  for (const [i, s] of steps.entries()) {
    if ((s.kind ?? s.tool) !== "browser_click" || s.error) continue;
    const own = eventsOf(steps, i, events);
    const down = own.find((e) => e.type === "pointerdown");
    const click = down && own.find((e) => e.type === "click" && e.t >= down.t);
    if (!click) continue;
    out.push({
      beforeMs: Math.round(down.t - s.start),
      inputMs: Math.round(((click.ts ?? click.t) - (down.ts ?? down.t)) * 10) / 10,
      afterMs: Math.round(s.end - click.t),
      requests: requests.some((r) => r.t >= click.t && r.t <= s.end),
    });
  }
  return out;
}

/**
 * The page's state at each action call whose input reached it, a call that then failed
 * included, from its first input event: `vis` is
 * `document.visibilityState` ("visible" or "hidden") and `focus` whether the page had the
 * window's focus. Counts by state over a run, as `{ "visible/focused": 4, "hidden/unfocused": 1 }`;
 * an event from a recorder that does not send the state counts as "unknown".
 */
export function actionVisibility(steps, events) {
  const out = {};
  for (const [i, s] of steps.entries()) {
    if (!LANDING[s.tool]) continue;
    const first = eventsOf(steps, i, events).find((e) => LANDING[s.tool].includes(e.type));
    if (!first) continue;
    const key = first.vis === undefined ? "unknown" : `${first.vis}/${first.focus ? "focused" : "unfocused"}`;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
