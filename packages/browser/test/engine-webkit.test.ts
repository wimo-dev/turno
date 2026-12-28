import { dirname } from "node:path";
import { expect, it } from "vitest";
import { webkitDoctor } from "../src/engine-webkit.js";
import { upstream } from "../src/upstream.js";
import { sandbox } from "./helpers/sandbox.js";

it("distinguishes a missing driver, binary or system libraries", () => {
  const sb = sandbox();
  try {
    expect(webkitDoctor(sb.env)).toContain("WebKit needs external playwright-core");
    const cache = ".cache/turno/webkit/node_modules/playwright-core";
    const manifest = sb.write(`${cache}/package.json`, JSON.stringify({ name: "playwright-core", version: "0.0.0" }));
    expect(webkitDoctor(sb.env)).toContain(`WebKit needs playwright-core@${upstream().version}`);
    const version = JSON.stringify({ name: "playwright-core", version: upstream().version });
    sb.write(`${cache}/package.json`, version);
    const binary = sb.write("browser/webkit", "");
    const bundle = (exists: boolean, problem?: string) => `
      exports.registry = { registry: { findExecutable: () => ({
        executablePath: () => ${JSON.stringify(exists ? binary : `${binary}.missing`)},
        _validateHostRequirements: async () => {
          ${problem ? `throw new Error(${JSON.stringify(problem)});` : ""}
        }
      }) } };
    `;
    const override = { ...sb.env, TURNO_PLAYWRIGHT_CORE: dirname(manifest) };
    sb.write(`${cache}/lib/coreBundle.js`, bundle(false));
    expect(webkitDoctor(override)).toBe("the browser binary is missing");
    sb.write(`${cache}/lib/coreBundle.js`, bundle(true, "the system libraries are missing"));
    expect(webkitDoctor(override)).toBe("the system libraries are missing");
    sb.write(`${cache}/lib/coreBundle.js`, bundle(true));
    expect(webkitDoctor(override)).toBeUndefined();
  } finally {
    sb.cleanup();
  }
});
