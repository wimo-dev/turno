import type { CSSProperties } from "react";
import s from "./product-tile.module.css";

/*
 * A tile of our own that stands for a product the page names (an agent, the driver, a browser):
 * the product's initial in the serif, or two letters when it shares that initial with another
 * product drawn in the same row (the four agents with a C, Chrome beside Camoufox). A product keeps
 * the same letters everywhere. It never draws the product's own mark. The three groups differ by shape as well as by
 * surface: agents on the glass surface, the driver with a dashed border, browsers with the
 * window-bar dots. Decorative: the product's name is always written beside it.
 */

type Kind = "agent" | "driver" | "browser";

const PRODUCTS: Record<string, { letters: string; kind: Kind }> = {
  "Claude Code": { letters: "Cl", kind: "agent" },
  Codex: { letters: "Co", kind: "agent" },
  Cursor: { letters: "Cu", kind: "agent" },
  "Copilot CLI": { letters: "Cp", kind: "agent" },
  "Gemini CLI": { letters: "G", kind: "agent" },
  Playwright: { letters: "P", kind: "driver" },
  Chrome: { letters: "Ch", kind: "browser" },
  Brave: { letters: "B", kind: "browser" },
  Edge: { letters: "E", kind: "browser" },
  Lightpanda: { letters: "L", kind: "browser" },
  Camoufox: { letters: "Cf", kind: "browser" },
};

export function ProductTile({ name, size, className }: { name: string; size: number; className?: string }) {
  const product = PRODUCTS[name] ?? { letters: name.slice(0, 1), kind: "agent" as Kind };
  const style = { "--pt": `${size}px` } as CSSProperties;
  return (
    <span className={[s.tile, s[product.kind], className].filter(Boolean).join(" ")} style={style} aria-hidden="true">
      {product.kind === "browser" ? (
        <span className={s.bar}>
          <i />
          <i />
          <i />
        </span>
      ) : null}
      <span className={s.letters}>{product.letters}</span>
    </span>
  );
}
