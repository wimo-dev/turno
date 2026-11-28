import { describe, expect, it } from "vitest";
import { highlightRect, highlightScale } from "../src/agent-cursor-cdp.js";

/**
 * Chrome draws `Overlay.highlightRect` times the screen's scale factor and leaves the page zoom
 * out; the agent cursor measures boxes in CSS pixels. Metrics as Chrome 158 reported them.
 */
describe("the browser-drawn highlight's rectangle", () => {
  it("divides a CSS box by the screen's scale factor on a Retina screen", () => {
    const k = highlightScale({
      layoutViewport: { clientWidth: 1628, clientHeight: 1514 },
      cssLayoutViewport: { clientWidth: 814, clientHeight: 757 },
      cssVisualViewport: { zoom: 1 },
    });
    expect(k).toBe(0.5);
    // The Username field of a login page: Chrome draws it back at (122, 124), 570 by 40.
    expect(highlightRect({ x: 122.1015625, y: 124, width: 569.796875, height: 39.5 }, k)).toEqual({
      x: 61,
      y: 62,
      width: 285,
      height: 20,
    });
  });

  it("adds the page zoom on a zoomed page", () => {
    // 125% on the same screen: 2.5 device pixels per CSS pixel.
    const k = highlightScale({
      layoutViewport: { clientWidth: 2000, clientHeight: 1600 },
      cssLayoutViewport: { clientWidth: 800, clientHeight: 640 },
      cssVisualViewport: { zoom: 1.25 },
    });
    expect(k).toBeCloseTo(0.625);
  });

  it("keeps CSS pixels on a plain screen or when the metrics are missing", () => {
    expect(
      highlightScale({
        layoutViewport: { clientWidth: 800, clientHeight: 600 },
        cssLayoutViewport: { clientWidth: 800, clientHeight: 600 },
        cssVisualViewport: { zoom: 1 },
      }),
    ).toBe(1);
    expect(highlightScale(undefined)).toBe(1);
    expect(
      highlightScale({
        layoutViewport: { clientWidth: 0, clientHeight: 0 },
        cssLayoutViewport: { clientWidth: 0, clientHeight: 0 },
      }),
    ).toBe(1);
  });
});
