#!/usr/bin/env node
// Writes lib/release-contributors.json: for each release tag of turno-cli and turno-browser, the
// people whose commits between the previous tag of the same package and this one touch the
// package's folder, with their commit count and whether it is their first release, and the count
// of pull requests in that range. The site builds on a shallow clone, so it reads this committed
// file instead of git. Run it from a full clone with every tag after a release:
//
//   node apps/docs/scripts/contributors.mjs
//
// The file keys people by GitHub login and never holds a name or an email address. A new author
// needs a line in LOGINS below and an avatar in public/contributors/<login>.png, fetched once with:
//
//   curl -sL "https://github.com/<login>.png?size=160" -o apps/docs/public/contributors/<login>.png
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(APP, "../..");
const OUT = join(APP, "lib/release-contributors.json");

/** Each package with release pages and the folder its commits touch. */
const PACKAGES = { "turno-cli": "packages/turno", "turno-browser": "packages/browser" };

/** The git author name of each person, as git records it, to their GitHub login. */
const LOGINS = {
  "William Frank Monroy Mamani": "william-monroy",
  mikemikimike: "mikemikimike",
};
const NAMES = Object.fromEntries(Object.entries(LOGINS).map(([name, login]) => [login, name]));

function git(...args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function fail(message) {
  console.error(`contributors: ${message}`);
  process.exit(1);
}

function semver(tag) {
  return tag
    .slice(tag.lastIndexOf("@") + 1)
    .split(".")
    .map(Number);
}

function bySemver(a, b) {
  const x = semver(a);
  const y = semver(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

if (git("rev-parse", "--is-shallow-repository") === "true") {
  fail("this is a shallow clone; run it from a clone with the full history and every tag (git fetch --unshallow --tags)");
}

/** Bots are not people: an author whose name ends in [bot] is left out. */
const isBot = (name) => name.endsWith("[bot]");

/** The authors of every commit reachable from a tag, in any folder, cached by tag. */
const authorsBefore = new Map();
function authorsUpTo(tag) {
  if (!authorsBefore.has(tag)) authorsBefore.set(tag, new Set(git("log", "--format=%an", tag).split("\n").filter(Boolean)));
  return authorsBefore.get(tag);
}

const releases = {};
const missing = [];
const unmapped = new Set();

for (const [pkg, folder] of Object.entries(PACKAGES)) {
  const tags = git("tag", "-l", `${pkg}@*`)
    .split("\n")
    .filter((tag) => /@\d+\.\d+\.\d+$/.test(tag))
    .sort(bySemver);
  tags.forEach((tag, i) => {
    const previous = tags[i - 1];
    const range = previous ? `${previous}..${tag}` : tag;
    const lines = git("log", "--format=%an%x09%s", range, "--", folder).split("\n").filter(Boolean);
    const commits = new Map();
    const pulls = new Set();
    for (const line of lines) {
      const [name, subject = ""] = line.split("\t");
      if (isBot(name)) continue;
      const login = LOGINS[name];
      if (!login) {
        unmapped.add(name);
        continue;
      }
      commits.set(login, (commits.get(login) ?? 0) + 1);
      // A squash merge ends its subject with (#123); a merge commit says "Merge pull request #123".
      const pull = /\(#(\d+)\)\s*$/.exec(subject) ?? /^Merge pull request #(\d+)/.exec(subject);
      if (pull) pulls.add(pull[1]);
    }
    if (commits.size === 0) {
      missing.push(tag);
      return;
    }
    // The first tag of a package has no release before it to compare with: nobody is marked.
    const before = previous ? authorsUpTo(previous) : undefined;
    releases[tag] = {
      pullRequests: pulls.size,
      people: [...commits]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([login, count]) => ({ login, commits: count, first: before ? !before.has(NAMES[login]) : false })),
    };
  });
}

if (unmapped.size > 0) {
  fail(
    `no GitHub login for ${[...unmapped].map((name) => `"${name}"`).join(", ")}. Add each to LOGINS in scripts/contributors.mjs ` +
      "(the login is on the commit's page on GitHub), fetch the avatar as the comment at the top says, and run it again.",
  );
}

const logins = new Set(Object.values(releases).flatMap((release) => release.people.map((person) => person.login)));
for (const login of logins) {
  if (!existsSync(join(APP, "public/contributors", `${login}.png`))) {
    fail(`public/contributors/${login}.png is missing; fetch it with the command at the top of this script`);
  }
}

const data = {
  about: "Written by apps/docs/scripts/contributors.mjs from git; do not edit by hand.",
  releases,
};
writeFileSync(OUT, `${JSON.stringify(data, null, 2)}\n`);
console.log(
  `contributors: ${Object.keys(releases).length} releases written to lib/release-contributors.json` +
    (missing.length ? `; no commits in the package folder for ${missing.join(", ")}` : ""),
);
