import { Orb } from "@/components/brand/orb";
import { ProductTile } from "@/components/brand/product-tile";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * The layers of turno-browser as the home page of the browser docs names them: your agent, the
 * gateway when turno runs it, the MCP server, and the Chrome on your machine with one profile per
 * identity. Words from docs/browser/index only. The tiles of the browsers and the three orbs (one
 * per identity palette) are pictures; the words beside them say the same.
 */
const BROWSERS = ["Chrome", "Brave", "Edge"];
const PALETTES = ["tb-pal-s", "tb-pal-w", "tb-pal-p"];

export function BrowserLayers() {
  return (
    <DiagramFrame
      title="The layers"
      description="The layers: a coding agent, with turno the gateway that runs one browser server for every session of every agent, turno-browser as the MCP server, and the Chrome installed on your machine, or Brave or Edge, with one persistent profile per identity"
    >
      <div className={s.layers}>
        <div className={s.bx}>
          <span className={s.t}>your agent</span>
          <span className={s.n}>a coding agent</span>
        </div>
        <div className={s.dn} aria-hidden="true" />
        <div className={`${s.bx} ${s.dash}`}>
          <span className={s.t}>With turno, the gateway</span>
          <span className={s.n}>one browser server for every session of every agent</span>
        </div>
        <div className={s.dn} aria-hidden="true" />
        <div className={`${s.bx} ${s.acc} ${s.row}`}>
          <Orb size={38} cursor={false} />
          <div>
            <span className={s.t}>turno-browser</span>
            <span className={s.n}>an MCP server · its own package and works without turno</span>
          </div>
        </div>
        <div className={s.dn} aria-hidden="true" />
        <div className={s.bx}>
          <div className={s.split}>
            <div>
              <span className={s.t}>the Chrome installed on your machine</span>
              <span className={s.n}>or Brave or Edge</span>
            </div>
            <span className={s.tiles} aria-hidden="true">
              {BROWSERS.map((name) => (
                <ProductTile key={name} name={name} size={22} />
              ))}
            </span>
          </div>
          <div className={s.profiles}>
            {PALETTES.map((palette) => (
              <Orb key={palette} size={22} className={palette} />
            ))}
            <span>one persistent profile per identity</span>
          </div>
        </div>
      </div>
    </DiagramFrame>
  );
}
