import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * The life of a tab with the default limits of docs/browser/tabs: at most 8 pages, a page parked
 * after 5 minutes unused and closed after 15, and Chrome closed after 15 minutes without a call.
 * Positions on the axis are minutes over 15, so the segments keep their true proportions. Open
 * time is the accent; parked is a neutral fill and says so in words.
 */
const PARK = `${(5 / 15) * 100}%`;

export function TabLifecycle() {
  return (
    <DiagramFrame
      title="The life of a tab"
      bars
      description="The default limits of an identity's Chrome on a time axis: at most 8 pages open; a page unused for 5 minutes is parked on about:blank and closes after 15 minutes; Chrome closes after 15 minutes without a tool call and opens again with the same profile on the next call"
    >
      <div className={s.life}>
        <div>
          <div className={s.lifeTitle}>
            At most <span className={s.mono}>max</span> pages open: 8
          </div>
          <div className={s.sqs} aria-hidden="true">
            {Array.from({ length: 8 }, (_, i) => (
              <i key={i} className={s.sq} />
            ))}
          </div>
          <div className={s.lifeNote}>past it, the least recently used page closes (never the agent&apos;s current tab)</div>
        </div>

        <div>
          <div className={s.lane}>
            <span className={s.laneName}>A page unused</span>
            <div className={s.bar}>
              <span className={`${s.seg} ${s.open} tb-grow`} style={{ width: PARK }}>
                open
              </span>
              <span className={`${s.seg} ${s.parked} tb-grow`}>
                parked<span className={s.n}>about:blank</span>
              </span>
            </div>
            <span className={s.end}>
              <span className={s.t}>it closes</span>
            </span>
          </div>

          <div className={s.lane}>
            <span className={s.laneName}>Chrome, without a tool call</span>
            <div className={s.bar}>
              <span className={`${s.seg} ${s.open} tb-grow`} style={{ flex: 1 }}>
                open
              </span>
            </div>
            <span className={s.end}>
              <span className={s.t}>Chrome closes</span>; it opens again with the same profile on the next call
            </span>
          </div>

          {/* The axis: ticks at 5 and 15 minutes, on the same scale as the bars above. */}
          <div className={`${s.lane} ${s.axisLane}`}>
            <div className={s.axis}>
              <i className={s.tick} style={{ left: PARK }} aria-hidden="true" />
              <i className={s.tick} style={{ right: 0 }} aria-hidden="true" />
              <span className={s.tickLabel} style={{ left: PARK, transform: "translateX(-50%)" }}>
                5 minutes
              </span>
              <span className={s.tickLabel} style={{ right: 0 }}>
                15 minutes
              </span>
            </div>
          </div>
        </div>
      </div>
    </DiagramFrame>
  );
}
