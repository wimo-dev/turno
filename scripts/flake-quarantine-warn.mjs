import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const endpoint = "repos/wimo-dev/turno/issues/665/comments";

export function postWarnings(entries, gh) {
  if (!entries.length) return;
  const pages = JSON.parse(gh(["api", "--paginate", "--slurp", endpoint]));
  const history = pages
    .flat()
    .filter((c) => c.user?.login === "github-actions[bot]")
    .map((c) => c.body)
    .join("\n");
  const lines = new Map();
  for (const { file, name, tracking, expiry, daysLeft } of entries) {
    const key = Buffer.from(JSON.stringify([file, name, expiry])).toString("base64url");
    const marker = `<!-- quarantine:${key} -->`;
    if (history.includes(marker)) continue;
    lines.set(
      key,
      `- \`${file} > ${name}\` ${tracking} expires ${expiry} UTC (${daysLeft} day${daysLeft === 1 ? "" : "s"} left) ${marker}`,
    );
  }
  if (!lines.size) return;
  const body = `${[...lines.values()].join("\n")}\n\nLink the fixing pull request in \`pr\`, or remove the entry.`;
  gh(["api", endpoint, "-f", `body=${body}`]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  postWarnings(JSON.parse(readFileSync(0, "utf8")), (args) => execFileSync("gh", args, { encoding: "utf8" }));
}
