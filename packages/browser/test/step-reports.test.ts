import { describe, expect, it } from "vitest";
import { type ApplyOptions, StepReports } from "../src/step-reports.js";
import type { ToolResult } from "../src/upstream.js";

const result = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const textOf = (r: ToolResult) => (r.content[0] as { text: string }).text;
const URL = "https://app.example/";
const PAGE = `### Page\n- Page URL: ${URL}\n- Page Title: App`;
/** Text results, masked as the host masks them: here a token in the query. */
const options = (current: string | undefined = URL): ApplyOptions => ({
  json: false,
  mask: (text) => text.replace(/access_token=[\w-]+/g, "access_token=[masked:k1]"),
  current,
});
const entries = (range: string) => `- New console entries: .out/console.log#L${range}`;

describe("StepReports", () => {
  it("adds the console count a step reported to a Page section that names the page alone", () => {
    const reports = new StepReports();
    reports.note(result(`### Result\nok\n${PAGE}\n- Console: 1 errors, 0 warnings\n### Events\n${entries("1")}`));
    reports.note(result("### Result\nok"));
    expect(textOf(reports.apply(result(`### Batch\n1. ok\n${PAGE}`), options()))).toBe(
      `### Batch\n1. ok\n${PAGE}\n- Console: 1 errors, 0 warnings\n### Events\n${entries("1")}`,
    );
  });

  it("matches a URL the step reported masked with the same URL in clear", () => {
    const reports = new StepReports();
    const masked = "https://app.example/s?access_token=[masked:k1]";
    reports.note(result(`### Page\n- Page URL: ${masked}\n- Page Title: S\n- Console: 1 errors, 0 warnings`));
    const clear = "### Page\n- Page URL: https://app.example/s?access_token=ya29-secret\n- Page Title: S";
    expect(textOf(reports.apply(result(clear), options()))).toBe(`${clear}\n- Console: 1 errors, 0 warnings`);
  });

  it("keeps a Page section with lines of its own, and one of another URL", () => {
    const reports = new StepReports();
    reports.note(result(`${PAGE}\n- Console: 2 errors, 0 warnings`));
    const current = `${PAGE}\n- Console: 3 errors, 0 warnings`;
    expect(textOf(reports.apply(result(current), options()))).toBe(current);
    const other = "### Page\n- Page URL: https://other.example/\n- Page Title: Other";
    expect(textOf(reports.apply(result(other), options()))).toBe(other);
  });

  it("keeps every step's console entries whole, in order, joined into one range when they follow each other", () => {
    const reports = new StepReports();
    for (let i = 1; i <= 12; i++) reports.note(result(`### Result\nok\n### Events\n${entries(String(i))}`));
    // The result's own line is the last step's: #L1 is not taken for part of #L12.
    expect(textOf(reports.apply(result(`### Batch\nok\n### Events\n${entries("12")}`), options()))).toBe(
      `### Batch\nok\n### Events\n${entries("1-L12")}`,
    );
    const gap = new StepReports();
    for (const range of ["1", "2-L4", "9"]) gap.note(result(`### Events\n${entries(range)}`));
    expect(textOf(gap.apply(result("### Batch\nok"), options()))).toBe(
      `### Batch\nok\n### Events\n${entries("1-L4")}\n${entries("9")}`,
    );
  });

  it("keeps the same download from two steps as two lines", () => {
    const reports = new StepReports();
    const download = "- Downloading file report.csv ...";
    reports.note(result(`### Events\n${download}`));
    reports.note(result(`### Events\n${download}`));
    expect(textOf(reports.apply(result(`### Batch\nok\n### Events\n${download}`), options()))).toBe(
      `### Batch\nok\n### Events\n${download}\n${download}`,
    );
  });

  it("adds the last reported Page section to a result without one only on that page, and leaves JSON and a quiet run alone", () => {
    const reports = new StepReports();
    expect(reports.apply(result("### Batch\n1. ok"), options())).toEqual(result("### Batch\n1. ok"));
    reports.note(result(`${PAGE}\n- Console: 0 errors, 1 warnings`));
    expect(textOf(reports.apply(result("### Error\nstopped"), options()))).toBe(
      `### Error\nstopped\n${PAGE}\n- Console: 0 errors, 1 warnings`,
    );
    expect(textOf(reports.apply(result("### Error\nstopped"), options("https://later.example/")))).toBe(
      "### Error\nstopped",
    );
    expect(textOf(reports.apply(result("### Error\nstopped"), { ...options(), current: undefined }))).toBe(
      "### Error\nstopped",
    );
    const json = result('{"isError": true}');
    expect(reports.apply(json, { ...options(), json: true })).toBe(json);
  });
});
