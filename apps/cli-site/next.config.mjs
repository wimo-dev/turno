import { createMDX } from "fumadocs-mdx/next";
import other from "./lib/other-site.json" with { type: "json" };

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
 * A permanent redirect to the same page on turno browser's site (lib/other-site.ts), for English
 * and Spanish and for the Markdown of the page.
 */
const away = (from, to = from) =>
  ["", "/es"].flatMap((lang) => [
    { source: `${lang}${from}.md`, destination: `${other.origin}${lang}${to}.md`, permanent: true },
    { source: `${lang}${from}`, destination: `${other.origin}${lang}${to}`, permanent: true },
  ]);

/**
 * Every address of turno browser's pages, which live on its own site: its landing page, its docs,
 * its releases, its posts and their cards, and the findings of `turno browser doctor`. Each goes
 * to the same page there. A `:path*` rule also catches the page's .md, which keeps its suffix.
 */
const browserPages = () => [
  { source: "/browser", destination: `${other.origin}/`, permanent: true },
  { source: "/es/browser", destination: `${other.origin}/es`, permanent: true },
  ...["", "/es"].flatMap((lang) => [
    { source: `${lang}/docs/browser.md`, destination: `${other.origin}${lang}/docs/browser.md`, permanent: true },
    { source: `${lang}/docs/browser`, destination: `${other.origin}${lang}/docs/browser`, permanent: true },
    { source: `${lang}/docs/browser/:path+`, destination: `${other.origin}${lang}/docs/browser/:path+`, permanent: true },
    { source: `${lang}/releases/browser.md`, destination: `${other.origin}${lang}/releases/browser.md`, permanent: true },
    { source: `${lang}/releases/browser`, destination: `${other.origin}${lang}/releases/browser`, permanent: true },
    { source: `${lang}/releases/browser/:path+`, destination: `${other.origin}${lang}/releases/browser/:path+`, permanent: true },
    // browser-without-display is turno's own finding and stays here.
    {
      source: `${lang}/docs/troubleshooting/browser-:id((?!without-display(?:\\.md)?$)[a-z0-9-]+(?:\\.md)?)`,
      destination: `${other.origin}${lang}/docs/browser/troubleshooting/:id`,
      permanent: true,
    },
  ]),
  ...away("/docs/concepts/browser-identities", "/docs/browser/identities"),
  ...other.posts.flatMap((slug) => away(`/blog/${slug}`)),
  ...other.posts.map((slug) => ({ source: `/og/blog/${slug}/card.png`, destination: `${other.origin}/og/blog/${slug}/card.png`, permanent: true })),
];

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // Pages that moved keep their old address.
  async redirects() {
    return [
      ...browserPages(),
      ...away("/docs/browser-alternatives", "/docs/browser/alternatives"),
      ...away("/docs/reference/turno-browser", "/docs/browser/reference/cli"),
      // The list of both products' releases is gone; turno's own list is the closest page.
      ...moved("/releases", "/releases/cli"),
      { source: "/releases/feed.xml", destination: "/releases/cli/feed.xml", permanent: true },
      ...moved("/docs/releases", "/releases/cli"),
      // Releases had one page per turno version, with both products in it. Each old address goes
      // to that version's turno-cli page, which links the turno-browser page of the same release.
      // 0.1.0 and 0.1.1 came out the same day and share the 0.1.1 page.
      ...moved("/docs/releases/v0-1-0", "/releases/cli/0-1-1"),
      ...moved("/docs/releases/v:version(\\d+-\\d+-\\d+)", "/releases/cli/:version"),
    ];
  },
  // The site is not for search engines yet: turno's pages are still served by turno.wimo.dev.
  async headers() {
    return [{ source: "/:path*", headers: [{ key: "X-Robots-Tag", value: "noindex" }] }];
  },
  // The Markdown of each page, for agents and the "copy as Markdown" button (lib/source.ts).
  async rewrites() {
    return [{ source: "/:path*.md", destination: "/llms.mdx/:path*.md" }];
  },
};

export default createMDX()(config);
