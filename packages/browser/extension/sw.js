// The panel's service worker. turno-browser-mcp puts the address of its live server and a code
// that works once here, over the DevTools protocol (`side-panel.ts`): never through a page, and
// never in a URL a site can see. The panel asks for them when it opens and trades the code for
// its own token. This extension has no content scripts, no host permissions and no web
// accessible resources, so no page can reach it or tell that it is there.

// One offer per panel page that opened, the newest first: two windows may open their panels at
// once. A code works for two minutes on the host; older ones are dropped here.
const OFFER_MS = 100_000;
let offers = [];

/** Called by the host: the server's origin and a fresh one-use code. */
globalThis.turnoOffer = (next) => {
  if (!next || typeof next.server !== "string" || typeof next.code !== "string") return false;
  offers = [{ offer: { server: next.server, code: next.code }, at: Date.now() }, ...offers].slice(0, 8);
  return true;
};

/**
 * Whether the sender is this extension's side panel, not a tab that opened panel.html: a side
 * panel's messages come with no tab (and no document id), a tab's with its tab.
 */
async function fromSidePanel(sender) {
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL("panel.html")) return false;
  const filter = { contextTypes: ["SIDE_PANEL"], ...(sender.documentId ? { documentIds: [sender.documentId] } : {}) };
  return (await chrome.runtime.getContexts(filter)).length > 0;
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only this extension's own pages can send (it has no content scripts), and only its side panel
  // gets a code: a tab sent to panel.html gets nothing.
  if (sender.id !== chrome.runtime.id || !message || message.type !== "connect") return false;
  fromSidePanel(sender)
    .then((ok) => {
      const now = Date.now();
      offers = offers.filter((o) => now - o.at < OFFER_MS);
      // A code works once: each panel takes its own.
      reply(ok ? (offers.shift()?.offer ?? null) : null);
    })
    .catch(() => reply(null));
  return true;
});

// The toolbar button opens the panel again after the person closed it.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
