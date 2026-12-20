/*
 * The words of the blog's own parts (the head of the list, covers, the head and end of a post,
 * the rail), in English and Spanish. The posts themselves are mostly English pages; under /es
 * they keep their text and these parts speak Spanish around them.
 */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const en = {
  kick: "the turno blog",
  title: ["Notes from ", "the build"] as readonly [string, string],
  posts: (n: number) => plural(n, "post", "posts"),
  feed: "Feed",
  latest: "Latest posts",
  readPost: "Read the post",
  everyPost: ["Every ", "post"] as readonly [string, string],
  all: "All",
  filterLabel: "Tags to show",
  shown: (n: number) => `${plural(n, "post", "posts")} shown`,
  measured: "measured",
  published: "published",
  updated: "updated",
  release: "release",
  releases: "releases",
  environment: "environment",
  howMeasured: "how it was measured",
  inThisPost: "in this post",
  contents: "Contents",
  theNumber: "the number",
  copyLink: "Copy link",
  copyMarkdown: "Copy markdown",
  copied: "Copied",
  copyFailed: "Copy failed",
  viewSource: "View source",
  evidence: "Evidence",
  method: "method",
  releasePage: "release page",
  githubRelease: "GitHub release",
  markdown: "markdown",
  sourceFile: "source file",
  changes: "changes",
  keepReading: ["Keep ", "reading"] as readonly [string, string],
  author: (name: string): readonly [string, string, string] => ["Written by ", name, ", who builds turno and turno-browser."],
};

export type BlogText = typeof en;

const es: BlogText = {
  kick: "el blog de turno",
  title: ["Notas de ", "la construcción"],
  posts: (n) => plural(n, "artículo", "artículos"),
  feed: "Feed",
  latest: "Últimos artículos",
  readPost: "Leer el artículo",
  everyPost: ["Todos los ", "artículos"],
  all: "Todos",
  filterLabel: "Etiquetas que se muestran",
  shown: (n) => `${plural(n, "artículo", "artículos")} a la vista`,
  measured: "medido",
  published: "publicado",
  updated: "actualizado",
  release: "versión",
  releases: "versiones",
  environment: "entorno",
  howMeasured: "cómo se midió",
  inThisPost: "en este artículo",
  contents: "Contenido",
  theNumber: "la cifra",
  copyLink: "Copiar enlace",
  copyMarkdown: "Copiar markdown",
  copied: "Copiado",
  copyFailed: "No se pudo copiar",
  viewSource: "Ver el código fuente",
  evidence: "Evidencia",
  method: "método",
  releasePage: "página de la versión",
  githubRelease: "versión en GitHub",
  markdown: "markdown",
  sourceFile: "archivo fuente",
  changes: "cambios",
  keepReading: ["Seguir ", "leyendo"],
  author: (name) => ["Escrito por ", name, ", que hace turno y turno-browser."],
};

const TEXT: Record<string, BlogText> = { en, es };

export function blogText(lang: string): BlogText {
  return TEXT[lang] ?? en;
}
