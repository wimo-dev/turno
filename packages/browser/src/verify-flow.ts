import type { BrowserContext, Page } from "patchright-core";
import { differences, fingerprintOf } from "./fingerprint.js";
import { type Flow, type FlowStep, type FlowTarget, fillParams, paramRefs } from "./flows.js";
import { within } from "./target-read.js";

export const VERIFY_FLOWS_ENV = "TURNO_BROWSER_VERIFY_FLOWS";

const VERIFY_MS = 12_000;
const STEP_MS = 2_000;
const MARK = /\[|%5b/i;

export interface VerificationStep {
  step: FlowStep;
  number: number;
  readCheck?: true;
}

export interface VerificationFinding {
  number: number;
  tool: string;
  readCheck?: true;
  status: "verified" | "missing" | "unverified";
  reason?: string;
}

export function verifyFlowsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[VERIFY_FLOWS_ENV] === "on";
}

export function verificationLines(report: readonly VerificationFinding[]): string[] {
  return [
    "### Read-only verification",
    ...report.map(
      ({ number, tool, readCheck, status, reason }) =>
        `- ${readCheck ? "Read check" : "Step"} ${number} (${tool}): ${status}${reason ? `. ${reason}` : ""}`,
    ),
  ];
}

export type VerifyExtraction = (
  page: Page,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<VerificationFinding["status"]>;

function finding(step: VerificationStep, status: VerificationFinding["status"], reason?: string): VerificationFinding {
  return {
    number: step.number,
    tool: step.step.tool,
    ...(step.readCheck ? { readCheck: true } : {}),
    status,
    ...(reason ? { reason } : {}),
  };
}

function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || MARK.test(value.replace(/\[[0-9a-f:]+\]/gi, ""))) return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search
      ? `${url.origin}${url.pathname}`
      : undefined;
  } catch {
    return undefined;
  }
}

async function finds(page: Page, target: FlowTarget): Promise<boolean> {
  for (const option of target.locators) {
    try {
      const locator = page.locator(option.selector);
      if ((await locator.count()) !== 1 || !(await locator.isVisible())) continue;
      if (!target.fingerprint) return true;
      const observed = await fingerprintOf(locator, page.url());
      if (observed && differences(target.fingerprint, observed).length === 0) return true;
    } catch {
      /* try the remaining locators */
    }
  }
  return false;
}

/** Only the operations in this list read the verification page. */
const READS = new Set(["browser_snapshot", "browser_read", "browser_wait_for", "browser_extract"]);

async function checkRead(
  page: Page,
  entry: VerificationStep,
  args: Record<string, unknown>,
  timeout: number,
  extract?: VerifyExtraction,
  signal?: AbortSignal,
): Promise<VerificationFinding> {
  const step = entry.step;
  const targets = Object.values(step.targets ?? {});
  if (typeof args.target === "string" && !targets.length) return finding(entry, "unverified", "No saved locator.");
  for (const target of targets)
    if (!(await finds(page, target))) return finding(entry, "missing", "No saved locator found one visible element.");
  if (step.tool === "browser_wait_for") {
    const waits: Promise<void>[] = [];
    if (typeof args.text === "string" && args.text)
      waits.push(page.getByText(args.text).first().waitFor({ state: "visible", timeout }));
    if (typeof args.textGone === "string" && args.textGone)
      waits.push(page.getByText(args.textGone).first().waitFor({ state: "hidden", timeout }));
    if (waits.length)
      return (await Promise.any(waits).then(
        () => true,
        () => false,
      ))
        ? finding(entry, "verified")
        : finding(entry, "missing", "The text condition was not met.");
    if (typeof args.time !== "number" || !Number.isFinite(args.time) || args.time < 0 || args.time * 1_000 > timeout)
      return finding(entry, "unverified", "The recorded wait is outside the verification limit.");
    await new Promise<void>((resolve) => setTimeout(resolve, (args.time as number) * 1_000));
  } else if (step.tool === "browser_extract") {
    if (!extract || typeof args.instruction !== "string")
      return finding(entry, "unverified", "No extraction model or instruction available.");
    const limit = AbortSignal.timeout(timeout);
    const status = await extract(page, args, signal ? AbortSignal.any([signal, limit]) : limit);
    return finding(
      entry,
      status,
      status === "missing"
        ? "The model found no data."
        : status === "unverified"
          ? "Extraction could not be checked."
          : undefined,
    );
  } else {
    await page.ariaSnapshot({ timeout });
  }
  return finding(entry, "verified");
}

export function savedVerificationSteps(flow: Flow): VerificationStep[] {
  return flow.steps.map((step, index) => ({ step, number: index + 1 }));
}

export async function verifyOnPage(
  page: Page,
  flow: Flow,
  entries: readonly VerificationStep[],
  until: number,
  signal?: AbortSignal,
  extract?: VerifyExtraction,
): Promise<VerificationFinding[]> {
  const values = Object.fromEntries(
    flow.params.flatMap((p) => (!p.sensitive && p.default !== undefined ? [[p.name, p.default]] : [])),
  );
  const firstStep = entries[0]?.step;
  const firstUrl = firstStep?.tool === "browser_navigate" ? firstStep.args.url : firstStep?.url;
  const start = webUrl(fillParams(firstUrl, values));
  const origin = start && new URL(start).origin;
  const reached = new Set<string>();
  let ready = false;
  let first = true;
  const report: VerificationFinding[] = [];
  for (const entry of entries) {
    const step = entry.step;
    const navigate = step.tool === "browser_navigate";
    if (signal?.aborted || Date.now() >= until) {
      report.push(finding(entry, "unverified", "Verification ended."));
      continue;
    }
    if (!navigate && !READS.has(step.tool)) {
      ready = false;
      first = false;
      report.push(finding(entry, "unverified", "Action skipped."));
      continue;
    }
    if (paramRefs(step.args).some((name) => !Object.hasOwn(values, name))) {
      if (navigate) {
        ready = false;
        first = false;
      }
      report.push(
        finding(entry, "unverified", navigate ? "Not checked: navigation." : "A parameter value is required."),
      );
      continue;
    }
    const args = fillParams(step.args, values) as Record<string, unknown>;
    const at = webUrl(step.url);
    const deadline = step.tool === "browser_extract" ? until : Math.min(until, Date.now() + STEP_MS);
    const timeout = () => Math.max(1, deadline - Date.now());
    try {
      if (navigate || (first && at)) {
        const url = navigate ? webUrl(args.url) : at;
        first = false;
        ready = false;
        // A recorded destination could perform an action on GET. Only reopen the start
        // or a same-origin address that the verification browser already loaded.
        if (!url || (url !== start && !reached.has(url))) {
          report.push(finding(entry, "unverified", "Not checked: navigation."));
          continue;
        }
        const response = await within(page.goto(url, { timeout: timeout(), waitUntil: "domcontentloaded" }), deadline);
        const loaded = webUrl(page.url());
        const ok = response !== "late" && response?.ok();
        if (ok && loaded && new URL(loaded).origin === origin) reached.add(loaded);
        ready = !!ok && loaded === url;
        if (navigate || !ready) {
          report.push(
            finding(entry, ready ? "verified" : "unverified", ready ? undefined : "The saved page did not load."),
          );
          continue;
        }
      }
      first = false;
      if (!ready || (at && at !== webUrl(page.url()))) {
        report.push(finding(entry, "unverified", "The recorded page state was not reached."));
        continue;
      }
      const checked = await within(checkRead(page, entry, args, timeout(), extract, signal), deadline);
      report.push(checked === "late" ? finding(entry, "unverified", "The check did not finish.") : checked);
    } catch {
      if (navigate) ready = false;
      report.push(finding(entry, "unverified", "The page could not be checked."));
    }
  }
  return report;
}

/** Verify after saving, in a disposable context with its own pages and stored state. */
export async function verifySavedFlow(
  flow: Flow,
  source: BrowserContext | undefined,
  entries: readonly VerificationStep[] = savedVerificationSteps(flow),
  signal?: AbortSignal,
  extract?: VerifyExtraction,
): Promise<VerificationFinding[]> {
  const unavailable = () => entries.map((entry) => finding(entry, "unverified", "No verification browser available."));
  if (!entries.length || !entries.some(({ step }) => step.tool === "browser_navigate" || READS.has(step.tool)))
    return entries.map((entry) => finding(entry, "unverified", "Action skipped."));
  const browser = source?.browser();
  if (!source || !browser || signal?.aborted) return unavailable();
  const until = Date.now() + VERIFY_MS;
  let context: BrowserContext | undefined;
  try {
    const state = await within(source.storageState(), until);
    if (state === "late") return unavailable();
    const opening = browser.newContext({ storageState: state, serviceWorkers: "block", acceptDownloads: false });
    const opened = await within(opening, until);
    if (opened === "late") {
      void opening.then((late) => late.close()).catch(() => {});
      return unavailable();
    }
    context = opened;
    const ready = await within(
      (async () => {
        await opened.route("**", (route) =>
          /^(GET|HEAD)$/.test(route.request().method()) ? route.continue() : route.abort("blockedbyclient"),
        );
        await opened.routeWebSocket("**", (socket) => socket.close());
      })(),
      until,
    );
    if (ready === "late") return unavailable();
    const page = await within(context.newPage(), until);
    return page === "late" ? unavailable() : await verifyOnPage(page, flow, entries, until, signal, extract);
  } catch {
    return unavailable();
  } finally {
    if (context)
      await within(
        context.close().catch(() => {}),
        Date.now() + STEP_MS,
      );
  }
}
