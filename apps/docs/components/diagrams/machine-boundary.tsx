import { Orb } from "@/components/brand/orb";
import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";
import { openHyphens } from "@/components/docs/head-parts";

/**
 * Your machine as a boundary (docs/browser/what-leaves-your-machine): what never leaves stays
 * inside, in --ok ("stays"), and each way out is grouped under the page's own section heading,
 * except the proxy, which is named by its table row. Words from that page. The dashed edge is
 * the boundary; each way out crosses it with a line.
 */
const INSIDE = ["Recordings", "The reputation log", "Session exports", "The live view, on 127.0.0.1 only"];

const OUT: { group: string; items: [string, string][] }[] = [
  { group: "The sites you browse", items: [["the sites you open in the browser", "your IP address, the cookies of that identity, and what you type or submit there"]] },
  {
    group: "When something is there to answer",
    items: [
      ["Natural language actions", "the first that answers"],
      ["Captcha solving", "the solver service you name"],
    ],
  },
  { group: "A proxy", items: [["all of that identity's browser traffic", "the proxy you name"]] },
  { group: "The proxy exit check", items: [["one HTTPS request through that proxy", "at most once a day per proxy"]] },
  { group: "Commands you run", items: [["turno-browser bench", "the public test pages"]] },
  {
    group: "Chrome's own traffic",
    items: [
      ["Updates", "Google's updater"],
      ["Safe Browsing", "under the profile's own settings"],
    ],
  },
  { group: "The turno CLI", items: [["checks the npm registry", "for a newer version at most once a day"]] },
];

export function MachineBoundary() {
  return (
    <DiagramFrame
      title="What leaves your machine"
      description="Your machine as a boundary: turno-browser has no account, no server of its own and no telemetry; recordings, the reputation log, session exports and the live view never leave; data goes out to the sites you browse, through natural language actions and captcha solving when something is there to answer, through a proxy you name, the proxy exit check, commands you run, Chrome's own traffic and the turno CLI's version check"
    >
      <div className={s.machine}>
        <div className={s.inside}>
          <span className={s.okLabel}>your machine</span>
          <div className={s.row}>
            <Orb size={46} cursor={false} />
            <div>
              <span className={s.selfName}>{openHyphens("turno-browser")}</span>
              <div className={s.selfNote}>no account, no server of its own and no telemetry</div>
            </div>
          </div>
          <span className={s.keepTitle}>What never leaves</span>
          <ul className={s.keeps}>
            {INSIDE.map((item) => (
              <li key={item} className="tb-pill tb-pill-ok">
                {item}
              </li>
            ))}
          </ul>
        </div>

        <ul className={s.outs}>
          {OUT.map(({ group, items }) => (
            <li key={group} className={s.outr}>
              <i aria-hidden="true" />
              <div>
                <span className={s.ot}>{group}</span>
                {items.map(([what, where]) => (
                  <span key={what} className={s.oi}>
                    <span className={s.ow}>{what}</span> · {where}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </DiagramFrame>
  );
}
