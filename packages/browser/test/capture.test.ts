import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { SessionCapture } from "../src/capture.js";

it("browser_capture's store drops what it kept and stops listening on stop and on a closed context", () => {
  // A relaunch closes the old context too: the close listener is what ends a capture then.
  for (const end of ["stop", "close"]) {
    const ctx = new EventEmitter();
    const capture = new SessionCapture(ctx as never, () => true, false);
    const frame = { page: () => ({ mainFrame: () => frame }) };
    ctx.emit("request", {
      frame: () => frame,
      url: () => "http://a.test/",
      method: () => "GET",
      resourceType: () => "xhr",
    });
    expect(capture.list()).toEqual(["1. [GET] http://a.test/ => no answer yet (xhr)"]);
    end === "stop" ? capture.stop() : ctx.emit("close");
    expect(capture.list()).toEqual(["No request recorded yet."]);
    expect(ctx.eventNames()).toEqual([]);
  }
});
