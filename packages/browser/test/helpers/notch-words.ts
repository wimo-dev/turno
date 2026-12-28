/**
 * A function for browser_evaluate that keeps every distinct thing the notch says, in the overlay's
 * own world (where browser_evaluate runs): each change of its words as it is made, in the tab's
 * session storage, so a test reads after a held call, or on the next page of the tab, what the
 * notch said meanwhile. Call it again on each new page. `NOTCH_WORDS` reads them back.
 */
export const LOG_WORDS = `() => {
  const key = "__notchWords";
  const said = JSON.parse(sessionStorage.getItem(key) ?? "[]");
  const keep = (w) => {
    if (w && w !== said.at(-1)) {
      said.push(w);
      sessionStorage.setItem(key, JSON.stringify(said));
    }
  };
  const hook = () => {
    const n = window.__turnoAgentCursor?.notch;
    if (!n || n.logged) return;
    n.logged = true;
    let words = n.words;
    keep(words);
    Object.defineProperty(n, "words", { configurable: true, get: () => words, set: (w) => { words = w; keep(w); } });
  };
  hook();
  setInterval(hook, 20);
  return true;
}`;
export const NOTCH_WORDS = `() => JSON.parse(sessionStorage.getItem("__notchWords") ?? "[]")`;
