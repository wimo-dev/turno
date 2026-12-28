#!/usr/bin/env node
// Writes lib/release-contributors.json: for each release tag of turno-cli and turno-browser, the
// people whose commits between the previous tag of the same package and this one touch the
// package's folder, with their commit count and whether it is their first release, and the count
// of pull requests in that range. The site builds on a shallow clone, so it reads this committed
// file instead of git.
//
// When: after the release tags of turno-cli or turno-browser are pushed, so that the new release
// pages get their "Who made" block and the lists show who made the newest version. Until it runs,
// a version with no entry simply has no such block. How: from the repository root of a clone with
// the full history and every tag (git fetch --unshallow --tags), then commit the JSON:
//
//   node apps/docs/scripts/contributors.mjs
//
// The file keys people by GitHub login and never holds a name or an email address. A new author
// needs a line in LOGINS below.
//
// It also keeps a copy of each person's GitHub picture (https://github.com/<login>.png) in
// public/contributors, in the two sizes the site draws, and lists them under "avatars". The site
// serves those copies, so a page asks GitHub for nothing. Each file has a hash of its bytes in its
// name: a picture that changes gets a new address and the old file is removed, so commit the
// folder with the JSON. Every picture is fetched again on each run, so a run can change the
// picture of a person who is not in the newest release. A picture that cannot be fetched keeps
// the copy from the last run, and an account that GitHub no longer has (404) keeps none. A person
// with no copy is drawn as the orb with the login's first letter.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(APP, "../..");
const OUT = join(APP, "lib/release-contributors.json");
const PICTURES = join(APP, "public/contributors");
/** The address the site serves the pictures at. */
const PICTURES_PATH = "/contributors";

/** The pictures kept of each person: the pixels asked of GitHub, for the small and the large orb. */
const PICTURE_SIZES = { small: 64, large: 208 };
/** The file extension of each image type GitHub serves a picture as. */
const PICTURE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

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
      "(the login is on the commit's page on GitHub) and run it again.",
  );
}

/** The pictures listed by the last run, to keep when GitHub cannot be reached. */
function previousAvatars() {
  try {
    return JSON.parse(readFileSync(OUT, "utf8")).avatars ?? {};
  } catch {
    return {};
  }
}

/** What a fetch of a picture ended in when there is no picture to keep. */
const GONE = "gone";
const FAILED = "failed";

/**
 * Fetches one size of a person's picture and writes it as <login>-<size>.<hash>.<ext>. Returns its
 * address on the site, GONE when GitHub has no such account any more (404), or FAILED when the
 * picture cannot be fetched or is not an image. A connection that drops while the picture
 * downloads is a failure like any other, so the run goes on.
 */
async function savePicture(login, size) {
  let response;
  let bytes;
  try {
    response = await fetch(`https://github.com/${login}.png?size=${size}`, { signal: AbortSignal.timeout(30_000) });
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return FAILED;
  }
  if (response.status === 404) return GONE;
  const extension = PICTURE_TYPES[(response.headers.get("content-type") ?? "").split(";")[0].trim()];
  if (!response.ok || !extension) return FAILED;
  const file = `${login}-${size}.${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}.${extension}`;
  mkdirSync(PICTURES, { recursive: true });
  writeFileSync(join(PICTURES, file), bytes);
  return `${PICTURES_PATH}/${file}`;
}

const before = previousAvatars();
const avatars = {};
const noPicture = [];
const logins = [...new Set(Object.values(releases).flatMap((release) => release.people.map((person) => person.login)))].sort();
for (const login of logins) {
  const picture = {};
  for (const [name, size] of Object.entries(PICTURE_SIZES)) {
    const kept = before[login]?.[name];
    let path = await savePicture(login, size);
    // A failed fetch keeps the copy from the last run; an account that is gone keeps none.
    if (path === FAILED) path = kept && existsSync(join(APP, "public", kept)) ? kept : undefined;
    if (path && path !== GONE) picture[name] = path;
  }
  // Both sizes or none: the site picks one by the size of the orb.
  if (Object.keys(picture).length === Object.keys(PICTURE_SIZES).length) avatars[login] = picture;
  else noPicture.push(login);
}

const data = {
  about: "Written by apps/docs/scripts/contributors.mjs from git and from each person's GitHub picture; do not edit by hand.",
  avatars,
  releases,
};
writeFileSync(OUT, `${JSON.stringify(data, null, 2)}\n`);
// Only now, with the JSON written, the pictures it no longer lists go: an older copy of a picture
// that changed, and the copies of a person who has none any more.
if (existsSync(PICTURES)) {
  const listed = new Set(Object.values(avatars).flatMap((picture) => Object.values(picture)));
  for (const file of readdirSync(PICTURES)) {
    if (!listed.has(`${PICTURES_PATH}/${file}`)) unlinkSync(join(PICTURES, file));
  }
}
console.log(
  `contributors: ${Object.keys(releases).length} releases written to lib/release-contributors.json` +
    (missing.length ? `; no commits in the package folder for ${missing.join(", ")}` : "") +
    `; ${Object.keys(avatars).length} pictures in public/contributors` +
    (noPicture.length ? `; no picture for ${noPicture.join(", ")} (drawn with the initial)` : ""),
);
