import { ProductTile } from "@/components/brand/product-tile";
import s from "./marks.module.css";

/*
 * The agents, the driver and the browsers of the layer drawing and the engines box: a tile of our
 * own with the product's letters (components/brand/product-tile.tsx) and the name under it (or
 * beside it, `row`).
 */
export function Mark({ name, row, on }: { name: string; row?: boolean; on?: boolean }) {
  return (
    <span className={`${s.mk} ${row ? s.row : ""} ${on ? s.on : ""}`} data-blip="">
      <ProductTile name={name} size={48} className={s.tile} />
      {name}
    </span>
  );
}
