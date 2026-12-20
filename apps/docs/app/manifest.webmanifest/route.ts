import { SITE_NAME } from "@/lib/layout.shared";

/*
 * The web manifest: the site's name, the icons of the root metadata (components/routes/metadata.ts)
 * and the colors of the light page (app/global.css).
 */

export const revalidate = false;

export function GET() {
  const manifest = {
    name: SITE_NAME,
    short_name: SITE_NAME,
    start_url: "/",
    display: "browser",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
      { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    ],
  };
  return Response.json(manifest, { headers: { "Content-Type": "application/manifest+json" } });
}
