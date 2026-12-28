import { requireSecretStore } from "turno-core/secrets";
import { flowLoginProblem } from "./flow-test.js";
import { type Flow, type FlowParam, type FlowStep, paramRefs } from "./flows.js";
import { Redactor } from "./redact.js";
import {
  MASK,
  type StorageState,
  cookieMaskReason,
  maskStorageValue,
  randomSegment,
  secretStrings,
} from "./storage-mask.js";
import { VAULT_NAMES, type VaultValues, vaultSite } from "./vault.js";

const MARK = /(?:\[|%5b)(?:vault|secret|redacted|masked)(?:\]|%5d|:|%3a)/i;
const SNAPSHOT_REF = /^(?:f\d+)?e\d+$/;
const quote = JSON.stringify;

type Args = Record<string, unknown>;
type Source = string[] | { todo: string };
const todo = (reason: string): Source => ({ todo: reason });

function record(value: unknown): Args | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Args) : undefined;
}

function text(value: unknown): value is string {
  return typeof value === "string" && !MARK.test(value) && !value.startsWith("keychain:");
}

function webUrl(value: unknown): URL | undefined {
  if (!text(value)) return undefined;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      url.search = "";
      url.hash = "";
      return url;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function only(args: Args, ...keys: string[]): boolean {
  return Object.keys(args).every((key) => keys.includes(key));
}

function containsSensitive(value: unknown, vault: VaultValues, mask: Redactor): boolean {
  if (typeof value === "string") return vault.holds(value) || vault.shows(value) || mask.text(value) !== value;
  if (value && typeof value === "object")
    return Object.values(value).some((part) => containsSensitive(part, vault, mask));
  return false;
}

function exportMask(vault: VaultValues, storage?: StorageState) {
  const mask = new Redactor();
  vault.redactInto(mask);
  const values: string[] = [];
  if (storage) {
    for (const cookie of storage.cookies)
      if (cookieMaskReason(cookie)) values.push(cookie.value, ...secretStrings(cookie.value));
    for (const origin of storage.origins) {
      for (const { name, value } of origin.localStorage) {
        if (maskStorageValue(name, value) !== value) values.push(value);
        values.push(...secretStrings(value));
      }
    }
    mask.maskStream(values, MASK);
  }
  return { mask, values };
}

function literalsOf(lines: string[]): string[] {
  return [...lines.join("\n").matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([json]) => {
    const literal = JSON.parse(json) as string;
    try {
      return decodeURIComponent(literal);
    } catch {
      return literal;
    }
  });
}

/** Reads explicitly supplied references for the export check. */
export async function suppliedFlowValues(flow: Flow, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (!env.TURNO_BROWSER_FLOW_PARAMS || !flow.params.some((param) => param.sensitive)) return [];
  let values: Args | undefined;
  try {
    values = record(JSON.parse(env.TURNO_BROWSER_FLOW_PARAMS));
  } catch {
    throw new Error("TURNO_BROWSER_FLOW_PARAMS must contain a JSON object.");
  }
  if (!values) throw new Error("TURNO_BROWSER_FLOW_PARAMS must contain a JSON object.");
  const items = flow.params.flatMap(({ name, sensitive }) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    return sensitive && typeof value === "string" && value.startsWith("keychain:")
      ? [value.slice("keychain:".length)]
      : [];
  });
  if (!items.length) return [];
  const store = requireSecretStore(env);
  return (await Promise.all(items.map((item) => store.get(item)))).filter(
    (value): value is string => value !== undefined,
  );
}

function targetOf(step: FlowStep, path = "target"): string | undefined {
  const target = step.targets?.[path];
  const selectors = target?.locators
    .map(({ selector }) => selector)
    .filter(
      (selector) =>
        text(selector) &&
        !!selector &&
        !SNAPSHOT_REF.test(selector) &&
        !/^(?:page\.|getBy\w+\(|locator\()/.test(selector),
    );
  if (!selectors?.length) return undefined;
  const fp = target?.fingerprint;
  if (!fp) return `${quote(selectors)}, undefined`;
  if (![fp.role, fp.name, fp.url, fp.label ?? "", fp.landmark ?? ""].every(text)) return undefined;
  const { role, name, url, label, landmark } = fp;
  return `${quote(selectors)}, ${quote({ role, name, url, label, landmark })}`;
}

function parameter(value: unknown, params: ReadonlyMap<string, FlowParam>): FlowParam | undefined {
  const ref = record(value);
  const name = ref?.$param;
  return ref && typeof name === "string" && only(ref, "$param") ? params.get(name) : undefined;
}

function valueExpression(value: unknown, params: ReadonlyMap<string, FlowParam>): string | undefined {
  const param = parameter(value, params);
  if (param) {
    if (param.sensitive || (param.default !== undefined && !text(param.default))) return undefined;
    return param.default === undefined
      ? `flowParam(${quote(param.name)})`
      : `flowParam(${quote(param.name)}, ${quote(param.default)})`;
  }
  return text(value) ? quote(value) : undefined;
}

function fill(
  step: FlowStep,
  target: string,
  value: unknown,
  params: ReadonlyMap<string, FlowParam>,
  submit = false,
): Source {
  const param = parameter(value, params);
  if (param?.sensitive) {
    const origin = webUrl(step.url)?.origin;
    if (!origin) return todo("add the recorded page origin before filling this sensitive parameter.");
    return [`await flowFillSecret(page, ${target}, ${quote(origin)}, ${quote(param.name)}, ${submit});`];
  }
  // Recorded text uses parameter slots. Ask for a slot when an older or hand-written step
  // has a literal fill value whose sensitivity was never recorded.
  if (!param && value !== "") return todo("use a parameter for the recorded text.");
  const expression = valueExpression(value, params);
  if (expression === undefined) return todo("supply this parameter at run time.");
  return [
    `const field = await flowTarget(page, ${target});`,
    `await field.fill(${expression});`,
    ...(submit ? ["await field.press('Enter');"] : []),
  ];
}

function fillForm(step: FlowStep, params: ReadonlyMap<string, FlowParam>): Source {
  if (!only(step.args, "fields") || !Array.isArray(step.args.fields)) return todo("supply the recorded form fields.");
  const lines: string[] = [];
  for (const [i, value] of step.args.fields.entries()) {
    const field = record(value);
    const target = targetOf(step, `fields.${i}.target`);
    if (!field || !target || !only(field, "type", "name", "value"))
      return todo(`review the locator or arguments for form field ${i + 1}.`);
    let source: Source;
    if (field.type === "textbox" || field.type === "slider") source = fill(step, target, field.value, params);
    else if (
      (field.type === "checkbox" || field.type === "radio") &&
      (field.value === "true" || field.value === "false")
    )
      source = [`await (await flowTarget(page, ${target})).setChecked(${field.value === "true"});`];
    else if (
      field.type === "combobox" &&
      parameter(field.value, params) &&
      valueExpression(field.value, params) !== undefined
    )
      source = [
        `await (await flowTarget(page, ${target})).selectOption({ label: ${valueExpression(field.value, params)} });`,
      ];
    else source = todo(`add form field ${i + 1} and its value reference.`);
    if (!Array.isArray(source)) return source;
    lines.push("{", ...source.map((line) => `  ${line}`), "}");
  }
  return lines;
}

function stepSource(
  step: FlowStep,
  id: string,
  params: ReadonlyMap<string, FlowParam>,
  env: NodeJS.ProcessEnv,
  keepSubmit: boolean,
): Source {
  const args = step.args;
  const optionTodo = () => todo("translate this tool and its recorded options to Playwright.");
  switch (step.tool) {
    case "browser_navigate": {
      const url = only(args, "url") && webUrl(args.url);
      if (
        url &&
        url.pathname.split("/").some((segment) => {
          try {
            const decoded = decodeURIComponent(segment);
            return /^[a-f0-9]{24,}$/i.test(decoded) || randomSegment(decoded);
          } catch {
            return true;
          }
        })
      )
        return todo("supply a web address without a credential in its path.");
      return url
        ? [`await page.goto(${quote(url.href)});`]
        : todo("supply the web address without credentials or parameters.");
    }
    case "browser_navigate_back":
    case "browser_navigate_forward":
    case "browser_reload": {
      const action = {
        browser_navigate_back: "goBack",
        browser_navigate_forward: "goForward",
        browser_reload: "reload",
      };
      return only(args) ? [`await page.${action[step.tool]}();`] : optionTodo();
    }
    case "browser_login": {
      const site = args.site;
      const method = args.method ?? "auto";
      if (!only(args, "site", "method") || !text(site) || !VAULT_NAMES.site.test(site))
        return todo("add the vault site and any custom sign-in fields.");
      if (method !== "auto" && method !== "password")
        return todo("add the sign-in for this vault authentication method.");
      const found = vaultSite(id, site, env);
      const problem = found && flowLoginProblem(found.site, method);
      if (problem) return todo(`${problem}.`);
      return [
        `${keepSubmit ? "loginEnter = " : ""}await flowVaultLogin(page, ${quote(id)}, ${quote(site)}, ${quote(method)});`,
      ];
    }
    case "browser_press_key": {
      const key = valueExpression(args.key, params);
      return only(args, "key") && key ? [`await page.keyboard.press(${key});`] : optionTodo();
    }
    case "browser_wait_for": {
      if (!only(args, "text", "textGone", "time")) return optionTodo();
      const time = args.time;
      if (time !== undefined && (typeof time !== "number" || !(time > 0 && time <= 30))) return optionTodo();
      const timeout = time === undefined ? "" : `, timeout: ${time * 1000}`;
      if (args.textGone === undefined && text(args.text))
        return [`await page.getByText(${quote(args.text)}).first().waitFor({ state: 'visible'${timeout} });`];
      if (args.text === undefined && text(args.textGone))
        return [`await page.getByText(${quote(args.textGone)}).first().waitFor({ state: 'hidden'${timeout} });`];
      if (args.text === undefined && args.textGone === undefined && typeof time === "number")
        return [`await new Promise<void>((resolve) => setTimeout(resolve, ${time * 1000}));`];
      return optionTodo();
    }
    case "browser_fill_form":
      return fillForm(step, params);
    case "browser_type":
    case "browser_click":
    case "browser_hover":
    case "browser_check":
    case "browser_uncheck":
    case "browser_select_option": {
      const target = targetOf(step);
      if (!target) return todo("add a Playwright locator for the recorded target.");
      const element = `(await flowTarget(page, ${target}))`;
      if (step.tool === "browser_type") {
        if (
          !only(args, "element", "text", "submit", "slowly") ||
          args.slowly ||
          (args.submit !== undefined && typeof args.submit !== "boolean")
        )
          return optionTodo();
        return fill(step, target, args.text, params, args.submit === true);
      }
      if (step.tool === "browser_click") {
        const { button, modifiers, doubleClick } = args;
        if (
          !only(args, "element", "button", "modifiers", "doubleClick") ||
          (button !== undefined && button !== "left" && button !== "middle" && button !== "right") ||
          (doubleClick !== undefined && typeof doubleClick !== "boolean") ||
          (modifiers !== undefined &&
            (!Array.isArray(modifiers) ||
              !modifiers.every((v) => ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"].includes(v))))
        )
          return optionTodo();
        return [`await ${element}.${doubleClick ? "dblclick" : "click"}(${quote({ button, modifiers })});`];
      }
      if (step.tool === "browser_select_option") {
        const values = args.values;
        if (!only(args, "element", "values") || !Array.isArray(values) || !values.every(text)) return optionTodo();
        return [`await ${element}.selectOption(${quote(values)});`];
      }
      return only(args, "element") ? [`await ${element}.${step.tool.slice("browser_".length)}();`] : optionTodo();
    }
    default:
      return todo("write the equivalent Playwright step.");
  }
}

/** Emit executable steps and leave a visible, failing placeholder for each unsupported step. */
export function playwrightFlow(
  flow: Flow,
  id: string,
  env: NodeJS.ProcessEnv,
  vault: VaultValues,
  storage?: StorageState,
  supplied: readonly string[] = [],
): { source: string; todos: number } {
  const { mask, values } = exportMask(vault, storage);
  for (const value of supplied) mask.addMasked(value, MASK);
  values.push(...supplied);
  const params = new Map(flow.params.map((param) => [param.name, param]));
  const keepSubmit = flow.steps.some((step) => step.signInSubmit);
  const body: string[] = [];
  let todos = 0;
  const steps = flow.steps.map((step, index) => {
    const tool =
      /^browser_[a-z0-9_]+$/.test(step.tool) && !containsSensitive(step.tool, vault, mask) ? step.tool : "unknown tool";
    const title = `Step ${index + 1} (${tool})`;
    const fields = paramRefs(step.args).map((name) => params.get(name));
    const url = step.tool === "browser_navigate" ? webUrl(step.args.url) : undefined;
    const args = url ? { ...step.args, url: url.href } : step.args;
    const generated = stepSource(step, id, params, env, keepSubmit);
    const lines = [args, step.targets, webUrl(step.url)?.href, fields, generated].some((value) =>
      containsSensitive(value, vault, mask),
    )
      ? todo("replace the saved sensitive value with a reference.")
      : generated;
    return { step, tool, title, lines };
  });
  const literals = steps.flatMap(({ lines }, index) =>
    Array.isArray(lines) ? literalsOf(lines).map((value) => ({ value, index })) : [],
  );
  literals.unshift({ value: flow.name, index: -1 });
  const fragments = new Set<number>();
  // Check unwrapped path pieces too, while keeping the original URL in the ordered scan.
  for (const { value, index } of literals) {
    const url = webUrl(value);
    if (url && vault.literalFragments(url.pathname.split("/"), values).size) fragments.add(index);
  }
  // Recheck after removing steps because that can put other fragments next to each other.
  for (;;) {
    const active = literals.filter(({ index }) => !fragments.has(index));
    const hits = vault.literalFragments(
      active.map(({ value }) => value),
      values,
    );
    if (!hits.size) break;
    for (const hit of hits) fragments.add(active[hit]!.index);
  }
  for (const [index, { step, tool, title, lines: generated }] of steps.entries()) {
    const lines = fragments.has(index) ? todo("replace the saved sensitive value with a reference.") : generated;
    if (!Array.isArray(lines)) {
      const note = `TODO ${title}: ${lines.todo}`;
      body.push(`  // ${note}`, `  await test.step(${quote(title)}, () => { throw new Error(${quote(note)}); });`, "");
      todos++;
      continue;
    }
    body.push(`  await test.step(${quote(title)}, async () => {`);
    if (step.signInSubmit)
      body.push(
        `    if (loginEnter === "submitted"${tool === "browser_press_key" ? ' || loginEnter === "pressed"' : ""}) return;`,
      );
    body.push(...lines.map((line) => `    ${line}`), "  });", "");
  }
  const helpers = ["flowFillSecret", "flowParam", "flowTarget", "flowVaultLogin"].filter((name) =>
    body.some((line) => line.includes(`${name}(`)),
  );
  const source = [
    'import { test } from "@playwright/test";',
    "",
    'process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";',
    'test.use({ trace: "off", screenshot: "off", video: "off", actionTimeout: 5_000 });',
    "",
    `test(${quote(fragments.has(-1) || containsSensitive(flow.name, vault, mask) ? "Exported flow" : flow.name)}, async (${helpers.length || body.some((line) => line.includes("page.")) ? "{ page }" : ""}) => {`,
    // Preserve the helper's ESM loading in CommonJS test projects.
    ...(helpers.length ? [`  const { ${helpers.join(", ")} } = await import("turno-browser/flow-test");`] : []),
    ...(keepSubmit ? ['  let loginEnter: "submitted" | "pressed" | undefined;'] : []),
    ...body.slice(0, -1),
    "});",
    "",
  ].join("\n");
  if (mask.text(source) !== source) throw new Error("The generated test contains a masked value. Nothing was written.");
  return { source, todos };
}
