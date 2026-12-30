import { Redactor } from "./redact.js";

export interface FlowReportCase {
  name: string;
  ok: boolean;
  /** Elapsed replay time in seconds. */
  time: number;
  message?: string;
}

/** Keep the step number from an already masked replay result. Page text stays out of CI reports. */
export function replayFailure(text: string): string {
  const heading = text.split("\n", 2);
  const redactor = new Redactor();
  const details = redactor.text(heading[0] === "### Error" ? (heading[1] ?? "") : "");
  const step = /^Step (\d{1,3}) of (\d{1,3}) \(/.exec(details);
  if (step) return `Step ${step[1]} of ${step[2]} failed.`;
  if (details.startsWith("Nothing ran:")) return "Flow parameters could not be prepared.";
  return "Flow replay failed.";
}

export function summarizeFlowReport(identity: string, flows: readonly FlowReportCase[]) {
  return {
    identity,
    tests: flows.length,
    failures: flows.filter((flow) => !flow.ok).length,
    time: Number(flows.reduce((total, flow) => total + flow.time, 0).toFixed(3)),
    flows,
  };
}

const XML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function xml(value: string): string {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: XML permits only these control characters.
      .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd")
      .replace(/[&<>"']/g, (char) => XML_ENTITIES[char]!)
  );
}

/** JUnit's testsuites wrapper, with one testcase per flow and seconds in each time attribute. */
export function junitFlowReport(report: ReturnType<typeof summarizeFlowReport>): string {
  const totals = `tests="${report.tests}" failures="${report.failures}" errors="0" time="${report.time.toFixed(3)}"`;
  const suite = xml(report.identity);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites ${totals}>`,
    `  <testsuite name="${suite}" ${totals} skipped="0">`,
  ];
  for (const result of report.flows) {
    const attributes = `name="${xml(result.name)}" classname="${suite}" time="${result.time.toFixed(3)}"`;
    if (result.ok) lines.push(`    <testcase ${attributes}/>`);
    else {
      const message = xml(result.message ?? "Flow replay failed.");
      lines.push(
        `    <testcase ${attributes}>`,
        `      <failure message="${message}" type="FlowFailure">${message}</failure>`,
        "    </testcase>",
      );
    }
  }
  return [...lines, "  </testsuite>", "</testsuites>"].join("\n");
}
