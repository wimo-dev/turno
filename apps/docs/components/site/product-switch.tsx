"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isBlogPath, productOf, switchTargets, withoutPrefix } from "@/lib/products";
import s from "./site-header.module.css";

const LABEL: Record<string, string> = { en: "Tools", es: "Herramientas" };

/** The product a page is about, from its path without the language prefix; none on the blog and the list of all releases. */
export function currentProduct(path: string): "turno" | "browser" | undefined {
  if (path === "/browser") return "browser";
  if (isBlogPath(path)) return undefined;
  const product = productOf(path);
  return product === "releases" ? undefined : product;
}

/**
 * The two tools of the toolkit, next to the wordmark: turno and turno browser, as a segmented
 * pill where the current one sits on a chip. The current one is the tool the page is about:
 * turno browser on its own page, in its docs and in its releases, turno elsewhere, and neither on
 * the list of releases that holds both or on the blog. Each link stays in the section the reader
 * is in (lib/products.ts): the other tool's docs from the docs, its releases from the releases,
 * its landing page from a landing page or the blog.
 */
export function ProductSwitch({ lang, home, className }: { lang: string; home: string; className?: string }) {
  const pathname = usePathname();
  const prefix = home === "/" ? "" : home;
  const path = withoutPrefix(pathname, prefix);
  const product = currentProduct(path);
  const targets = switchTargets(path);
  const href = (target: string) => (target === "/" ? home : `${prefix}${target}`);
  return (
    <nav aria-label={LABEL[lang] ?? LABEL.en} className={className ? `${s.products} ${className}` : s.products}>
      {/* No prefetch: the other tool's page would preload styles this page never uses. */}
      <Link href={href(targets.turno)} prefetch={false} className={s.product} aria-current={product === "turno" ? "true" : undefined}>
        turno
      </Link>
      <Link href={href(targets.browser)} prefetch={false} className={s.product} aria-current={product === "browser" ? "true" : undefined}>
        turno browser
      </Link>
    </nav>
  );
}
