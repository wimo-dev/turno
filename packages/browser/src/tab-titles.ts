import type { Page } from "patchright-core";
import type { UpstreamTab } from "./upstream.js";

const INSTALLED = Symbol("turno.familyTitleRace");

/** A wait for a dialog in a page's tab family: `shown` resolves once one shows; `stop` drops it. */
export interface FamilyDialogWait {
  shown: Promise<void>;
  stop(): void;
}

/**
 * Every response ends with the list of tabs (a `browser_tabs` action, and any call that leaves more
 * than one tab open), and upstream builds each line with the tab's title, read racing the dialogs
 * of that tab only (`headerSnapshot`). A popup and its opener
 * share a renderer, so a popup's dialog holds the opener's scripts too: the opener's title read
 * then waits until the dialog is answered, and the call with it. While a tab builds its line, its
 * race also ends once a dialog shows anywhere in its family (`familyDialog`): the line then has
 * no title, as upstream's does for a tab that shows a dialog itself.
 */
export function installFamilyTitleRace(tab: UpstreamTab, familyDialog: (page: Page) => FamilyDialogWait): void {
  const marked = tab as unknown as Record<symbol, boolean>;
  if (marked[INSTALLED]) return;
  marked[INSTALLED] = true;
  const race = tab._raceAgainstModalStates.bind(tab);
  const header = tab.headerSnapshot.bind(tab);
  let reading = 0;
  tab._raceAgainstModalStates = (action) => {
    if (!reading) return race(action);
    return race(async () => {
      const wait = familyDialog(tab.page);
      const read = action();
      read.catch(() => {});
      try {
        await Promise.race([read, wait.shown]);
      } finally {
        wait.stop();
      }
    });
  };
  tab.headerSnapshot = async () => {
    reading++;
    try {
      return await header();
    } finally {
      reading--;
    }
  };
}
