"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isBlogPath, productOf, switchTargets, withoutPrefix } from "@/lib/products";

const LABEL: Record<string, string> = { en: "Tools", es: "Herramientas" };

/**
 * The two tools of the toolkit, next to the logo: turno and turno-browser. The current one is
 * the tool the page is about: turno-browser on its own page, in its docs and in its releases,
 * turno elsewhere, and neither on the list of releases that holds both or on the blog. Each link
 * stays in the section the reader is in (lib/products.ts): the other tool's docs from the docs,
 * its releases from the releases, its landing page from a landing page or the blog.
 */
export function ProductSwitch({ lang, home }: { lang: string; home: string }) {
  const pathname = usePathname();
  const prefix = home === "/" ? "" : home;
  const path = withoutPrefix(pathname, prefix);
  const product = path === "/browser" ? "browser" : isBlogPath(path) ? undefined : productOf(path);
  const targets = switchTargets(path);
  const href = (target: string) => (target === "/" ? home : `${prefix}${target}`);
  return (
    <nav aria-label={LABEL[lang] ?? LABEL.en} className="d-products">
      {/* No prefetch: the other tool's page would preload styles this page never uses. */}
      <Link href={href(targets.turno)} prefetch={false} className="d-product" aria-current={product === "turno" ? "true" : undefined}>
        turno
      </Link>
      <Link href={href(targets.browser)} prefetch={false} className="d-product" aria-current={product === "browser" ? "true" : undefined}>
        turno-browser
      </Link>
    </nav>
  );
}
