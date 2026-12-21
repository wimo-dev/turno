"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { AreaLink } from "@/lib/areas";

/**
 * The areas of the site at the top of the sidebar: turno-browser's docs, releases and
 * troubleshooting. Each area is a folder with its own sidebar, so this is how a reader moves
 * between them. Drawn like the landing's identity picker: a tinted box with a mono label, the
 * current area raised on the window color.
 */
export function AreaTabs({ areas, label }: { areas: AreaLink[]; label: string }) {
  const pathname = usePathname();
  // Areas nest (/docs/browser holds /docs/browser/troubleshooting), so the longest matching prefix is the current one.
  const current = areas
    .filter((area) => pathname === area.href || pathname.startsWith(`${area.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];

  return (
    <nav aria-label={label} className="d-areas">
      <span aria-hidden className="d-areas-label">
        {label.toLowerCase()}
      </span>
      <span className="d-areas-list">
        {areas.map((area) => (
          <Link key={area.id} href={area.href} className="d-area" aria-current={area === current ? "true" : undefined}>
            <i aria-hidden />
            <span className="d-area-name">{area.name}</span>
            <span className="d-area-count" aria-hidden>
              {area.count}
            </span>
          </Link>
        ))}
      </span>
    </nav>
  );
}
