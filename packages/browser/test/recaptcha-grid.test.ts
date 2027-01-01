import { describe, expect, it } from "vitest";
import {
  MAX_RELOADS,
  MAX_ROUNDS,
  isGridTraffic,
  readGridRound,
  readGridVerdict,
  roundAnswer,
  stripXssi,
} from "../src/recaptcha-grid.js";

/**
 * The grid's traffic and its policy, read without a browser: the bodies Google sends, and the band
 * that reloads a round rather than guess. The clicks run on real Chrome in act-chrome.
 */

describe("the grid's own traffic", () => {
  it("drops the XSSI prefix Google wraps its answers in", () => {
    expect(stripXssi(')]}\'\n["car",true]')).toBe('["car",true]');
    expect(stripXssi('["car"]')).toBe('["car"]');
  });

  it("reads the round's shape, prompt and image addresses", () => {
    const body =
      ')]}\'\n["image",3,"cars",null,null,9]\nhttps:\\/\\/www.gstatic.com/recaptcha/api2/1.png\nhttps://www.gstatic.com/recaptcha/api2/2.png';
    const round = readGridRound(body);
    expect(round?.shape).toBe("image");
    expect(round?.prompt).toBe("cars");
    expect(round?.images).toHaveLength(2);
  });

  it("reads the verdict: true passed, false retry, a new challenge next", () => {
    expect(readGridVerdict(")]}'\ntrue")).toBe("passed");
    expect(readGridVerdict(")]}'\nfalse")).toBe("retry");
    expect(readGridVerdict(')]}\'\n[["rresp","token"]]')).toBe("next");
    expect(readGridVerdict("<html>")).toBe("unknown");
  });

  it("knows the grid's URLs and not the anchor's", () => {
    expect(isGridTraffic("https://www.google.com/recaptcha/api2/reload?k=x")).toBe(true);
    expect(isGridTraffic("https://recaptcha.net/recaptcha/enterprise/userverify")).toBe(true);
    expect(isGridTraffic("https://www.google.com/recaptcha/api2/anchor?k=x")).toBe(false);
  });
});

// The round policy (the band that reloads) is tested in the native core, as band_policy.
// One round's answer is tested there too, through round_decision.

describe("the round loop's pieces", () => {
  it("reloads when a tile lands in the band, and answers the rest", () => {
    expect(roundAnswer([0.9, 0.5, 0.1], 3)).toEqual({ reload: true });
    expect(roundAnswer([0.9, 0.66, 0.1], 3)).toEqual({ reload: false, answer: [true, true, false] });
    expect(roundAnswer([0.9], 3)).toBeUndefined();
  });

  it("counts a grid against Captain's limits", () => {
    expect(MAX_ROUNDS).toBe(5);
    expect(MAX_RELOADS).toBe(3);
  });
});
