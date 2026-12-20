import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * The status line with each part numbered, in its Unicode look (docs/ui.md), on the dark block of
 * the terminal. The values are an example and the colors are the terminal's; the numbered list
 * under it says what each part means, and is the drawing's text alternative.
 */
const PARTS: [string, string][] = [
  ["Profile and plan", "The pill. Its color comes from the profile's color in config.toml."],
  ["5 h usage", "The account's 5 hour window and the time until it resets."],
  ["Weekly usage", "The account's weekly window and the time until it resets."],
  ["Context", "Context used, as a bar and as tokens."],
  ["Turns left", "Turns left in the 5 h window, estimated from recent turns."],
  ["Project and branch", "The project (and worktree) and its git branch, read without running git."],
  ["Lines changed", "Lines added and removed."],
  ["Model and effort", "The model of the conversation and its effort."],
  ["Cost", "The API-equivalent cost of the conversation, subagents included."],
];

function Mark({ n }: { n: number }) {
  return <sup className={s.mark}>{n}</sup>;
}

const sep = <span className="text-[#5c6370]"> │ </span>;

export function StatusLine() {
  return (
    <DiagramFrame title="The status line">
      <div className={`tb-cb ${s.status}`}>
        <div className="tb-cbh">
          <span className="tb-cbd" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
        <div className={s.statusBody}>
          <div className={s.statusLine}>
            <span className="rounded-sm px-2 py-0.5 font-semibold text-white" style={{ backgroundColor: "#2457f5" }}>
              ◉ work · Max
            </span>
            <Mark n={1} />
            {sep}
            <span className="text-[#98c379]">⧗ ▰▰▰▱▱▱▱▱ 41%</span> <span className="text-[#abb2bf]">↺ 2h01m</span>
            <Mark n={2} />
            {sep}
            <span className="text-[#e5c07b]">▦ ▰▰▰▰▰▱▱▱ 67%</span> <span className="text-[#abb2bf]">↺ 2d7h</span>
            <Mark n={3} />
            {sep}
            <span className="text-[#98c379]">◔ [##--------] 23%</span> 230k/1M
            <Mark n={4} />
            {sep}
            <span className="text-[#98c379]">▮ ~38 turns</span>
            <Mark n={5} />
          </div>
          <div className={s.statusLine}>
            <span className="font-semibold text-[#61afef]">▣ acme</span>
            {sep}
            <span className="text-[#56b6c2]">⎇ main</span>
            <Mark n={6} />
            {sep}± <span className="text-[#98c379]">+128</span> <span className="text-[#e06c75]">−14</span>
            <Mark n={7} />
            {sep}
            <span className="text-[#c678dd]">◈ Opus 5.5 ✦ high</span>
            <Mark n={8} />
            {sep}
            <span className="font-semibold text-[#98c379]">$4.82</span> <span className="text-[#abb2bf]">(sub $1)</span>
            <Mark n={9} />
          </div>
        </div>
      </div>
      <ol className={s.legend}>
        {PARTS.map(([name, what], i) => (
          <li key={name}>
            <span className={s.num}>{i + 1}</span>
            <span>
              <span className={s.t}>{name}.</span> {what}
            </span>
          </li>
        ))}
      </ol>
    </DiagramFrame>
  );
}
