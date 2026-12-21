import type { MetadataRoute } from "next";
import { SITE } from "@/lib/layout.shared";

/** Every page is open to search engines; the sitemap lists them. */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", allow: "/" }, sitemap: `${SITE}/sitemap.xml` };
}
