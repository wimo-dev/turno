/*
 * The words of the release pages' own parts (head, lists, contributors), in English and Spanish.
 * The release notes themselves are English pages; under /es they keep their text and these parts
 * speak Spanish around them.
 */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const en = {
  releases: "Releases",
  and: "and",
  latest: "Latest",
  released: "Released",
  minor: "minor",
  patch: "patch",
  filterLabel: "Versions to show",
  filter: { all: "All", minor: "Minor", patch: "Patch" },
  shown: (n: number) => `${plural(n, "version", "versions")} shown`,
  everyVersion: ["Every ", "version"] as readonly [string, string],
  since: (n: number, day: string) => `${plural(n, "version", "versions")} since ${day}`,
  rhythm: (n: number, name: string, from: string, to: string) => `${plural(n, "version", "versions")} of ${name} by date, from ${from} to ${to}`,
  read: "Read the release",
  readShort: "Read",
  commits: (n: number) => plural(n, "commit", "commits"),
  pulls: (n: number) => plural(n, "pull request", "pull requests"),
  with: "with",
  first: "first contribution",
  whoMade: "Who made ",
  contributorsToc: "Contributors",
  contributorsOf: (name: string) => `Contributors to ${name}`,
  onGitHub: (login: string) => `@${login} on GitHub`,
  yourPull: "Your pull request puts you here",
  githubRelease: "GitHub release",
  changelog: "Changelog",
  blog: "blog",
  allVersions: "all versions",
  olderVersion: "Older version",
  glanceLabel: "What this version changes",
  glance: {
    highlights: ["highlight", "highlights"],
    changes: ["change", "changes"],
    "changed-behavior": ["changed behavior", "changed behaviors"],
    fixes: ["fix", "fixes"],
    more: ["more", "more"],
  } as Record<string, readonly [string, string]>,
};

export type ReleaseText = typeof en;

const es: ReleaseText = {
  releases: "Versiones",
  and: "y",
  latest: "Última",
  released: "Publicada el",
  minor: "menor",
  patch: "parche",
  filterLabel: "Versiones que se muestran",
  filter: { all: "Todas", minor: "Menores", patch: "Parches" },
  shown: (n) => `${plural(n, "versión", "versiones")} a la vista`,
  everyVersion: ["Todas las ", "versiones"],
  since: (n, day) => `${plural(n, "versión", "versiones")} desde ${day}`,
  rhythm: (n, name, from, to) => `${plural(n, "versión", "versiones")} de ${name} por fecha, de ${from} a ${to}`,
  read: "Leer la versión",
  readShort: "Leer",
  commits: (n) => plural(n, "commit", "commits"),
  pulls: (n) => plural(n, "pull request", "pull requests"),
  with: "con",
  first: "primera contribución",
  whoMade: "Quién hizo la ",
  contributorsToc: "Quién la hizo",
  contributorsOf: (name) => `Quién hizo ${name}`,
  onGitHub: (login) => `@${login} en GitHub`,
  yourPull: "Tu pull request te pone aquí",
  githubRelease: "Versión en GitHub",
  changelog: "Registro de cambios",
  blog: "blog",
  allVersions: "todas las versiones",
  olderVersion: "Versión anterior",
  glanceLabel: "Lo que cambia en esta versión",
  glance: {
    highlights: ["destacado", "destacados"],
    changes: ["cambio", "cambios"],
    "changed-behavior": ["cambio de comportamiento", "cambios de comportamiento"],
    fixes: ["corrección", "correcciones"],
    more: ["más", "más"],
  },
};

const TEXT: Record<string, ReleaseText> = { en, es };

export function releaseText(lang: string): ReleaseText {
  return TEXT[lang] ?? en;
}
