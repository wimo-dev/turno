import { createMDX } from "fumadocs-mdx/next";
import other from "./lib/other-site.json" with { type: "json" };
import { BROWSER, DOCTOR_CHECKS } from "./reference/doctor-checks.mjs";

/**
 * A permanent redirect, for English and for Spanish under /es, and for the Markdown of the page
 * (its address plus .md), which would otherwise fall through to the rewrite below and not be found.
 */
const moved = (from, to) =>
  ["", "/es"].flatMap((lang) => [
    { source: `${lang}${from}.md`, destination: `${lang}${to}.md`, permanent: true },
    { source: `${lang}${from}`, destination: `${lang}${to}`, permanent: true },
  ]);

/**
 * A permanent redirect to a page on turno's site (lib/other-site.ts), the same path unless `to`
 * says otherwise, for English and Spanish and for the Markdown of the page.
 */
const away = (from, to = from) =>
  ["", "/es"].flatMap((lang) => [
    { source: `${lang}${from}.md`, destination: `${other.origin}${lang}${to}.md`, permanent: true },
    { source: `${lang}${from}`, destination: `${other.origin}${lang}${to}`, permanent: true },
  ]);

/**
 * Every address of turno's pages, which live on its own site: its docs (everything under /docs
 * but /docs/browser), its releases, its posts and their cards, and its images. Each goes in one
 * hop to its page there, so these rules come after the ones that keep a page on this site.
 */
const turnoPages = () => [
  // Under /docs/releases the docs had one page per turno version, with both products in it, then
  // the list of both products' releases. Each goes to turno's own page or list. 0.1.0 and 0.1.1
  // came out the same day and share the 0.1.1 page.
  ...away("/docs/releases", "/releases/cli"),
  ...away("/docs/releases/v0-1-0", "/releases/cli/0-1-1"),
  ...away("/docs/releases/v:version(\\d+-\\d+-\\d+)", "/releases/cli/:version"),
  // turno's releases and their feed. A `:path+` also catches a page's .md, which keeps its suffix.
  ...away("/releases/cli"),
  ...["", "/es"].map((lang) => ({ source: `${lang}/releases/cli/:path+`, destination: `${other.origin}${lang}/releases/cli/:path+`, permanent: true })),
  // turno's docs: the home, and any other docs page but turno browser's (/docs/browser, its pages
  // and their .md). A `:rest` that ends in .md keeps it.
  ...away("/docs"),
  ...["", "/es"].map((lang) => ({
    source: `${lang}/docs/:rest((?!browser(?:/|\\.md$|$)).+)`,
    destination: `${other.origin}${lang}/docs/:rest`,
    permanent: true,
  })),
  ...other.posts.flatMap((slug) => away(`/blog/${slug}`)),
  ...other.posts.map((slug) => ({ source: `/og/blog/${slug}/card.png`, destination: `${other.origin}/og/blog/${slug}/card.png`, permanent: true })),
  { source: "/demo.gif", destination: `${other.origin}/demo.gif`, permanent: true },
  { source: "/statusline.png", destination: `${other.origin}/statusline.png`, permanent: true },
];

const browserFindingMoves = DOCTOR_CHECKS.filter((check) => check.source === BROWSER).map((check) => {
  const id = check.id.replace(/^browser-/, "");
  return moved(`/docs/troubleshooting/${check.id}`, `/docs/browser/troubleshooting/${id}`);
});

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // Pages that moved keep their old address.
  async redirects() {
    return [
      // The turno browser landing is the home page. Its old address keeps any #fragment, which
      // the browser carries over to the new location.
      { source: "/browser", destination: "/", permanent: true },
      { source: "/es/browser", destination: "/es", permanent: true },
      ...moved("/docs/browser-alternatives", "/docs/browser/alternatives"),
      ...moved("/docs/reference/turno-browser", "/docs/browser/reference/cli"),
      ...moved("/docs/concepts/browser-identities", "/docs/browser/identities"),
      ...browserFindingMoves.flat(),
      // The list and the feed of both products' releases lead to this site's own; turno's are on
      // its site.
      ...moved("/releases", "/releases/browser"),
      { source: "/releases/feed.xml", destination: "/releases/browser/feed.xml", permanent: true },
      ...turnoPages(),
    ];
  },
  // A contributor's picture has a hash of its bytes in its name (scripts/contributors.mjs), so a
  // browser and the CDN may keep it for good.
  async headers() {
    return [
      {
        source: "/contributors/:file",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
  // The Markdown of each page, for agents and the "copy as Markdown" button (lib/source.ts).
  async rewrites() {
    return [{ source: "/:path*.md", destination: "/llms.mdx/:path*.md" }];
  },
};

export default createMDX()(config);
