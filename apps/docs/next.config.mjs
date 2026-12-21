import { createMDX } from "fumadocs-mdx/next";
import { DOCTOR_CHECKS } from "./reference/doctor-checks.mjs";

/**
 * A permanent redirect, for English and for Spanish under /es, and for the Markdown of the page
 * (its address plus .md), which would otherwise fall through to the rewrite below and not be found.
 */
const moved = (from, to) =>
  ["", "/es"].flatMap((lang) => [
    { source: `${lang}${from}.md`, destination: `${lang}${to}.md`, permanent: true },
    { source: `${lang}${from}`, destination: `${lang}${to}`, permanent: true },
  ]);

const browserFindingMoves = DOCTOR_CHECKS.filter((check) => check.source === "packages/browser/src/doctor.ts").map((check) => {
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
      ...browserFindingMoves.flat(),
      ...moved("/docs/releases", "/releases"),
      // Releases had one page per turno version, with both products in it. Each old address goes
      // to that version's turno-cli page, which links the turno-browser page of the same release.
      // 0.1.0 and 0.1.1 came out the same day and share the 0.1.1 page.
      ...moved("/docs/releases/v0-1-0", "/releases/cli/0-1-1"),
      ...moved("/docs/releases/v:version(\\d+-\\d+-\\d+)", "/releases/cli/:version"),
    ];
  },
  // The Markdown of each page, for agents and the "copy as Markdown" button (lib/source.ts).
  async rewrites() {
    return [{ source: "/:path*.md", destination: "/llms.mdx/:path*.md" }];
  },
};

export default createMDX()(config);
