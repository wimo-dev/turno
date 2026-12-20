import s from "./diagram.module.css";
import { DiagramFrame } from "./frame";

/**
 * A folder tree where each folder shows the profile that opens it, in that profile's palette and
 * by name: a rule covers a folder and everything under it, and the longest matching path wins.
 * Folders that carry a rule are in bold.
 */
type Row = { depth: number; last: boolean[]; name: string; profile: "work" | "personal"; note: string; rule?: boolean };

const ROWS: Row[] = [
  { depth: 0, last: [], name: "~/code/", profile: "personal", note: "no rule: the default profile" },
  { depth: 1, last: [false], name: "acme/", profile: "work", note: "turno profile assign ~/code/acme work", rule: true },
  { depth: 2, last: [false, false], name: "api/", profile: "work", note: "under acme, so the same rule" },
  { depth: 2, last: [false, true], name: "web/", profile: "work", note: "a git worktree matches its main repository's rule" },
  { depth: 1, last: [false], name: "oss/", profile: "personal", note: 'default, with a server set: mcp_deny = ["mail"]', rule: true },
  { depth: 1, last: [true], name: "notes/", profile: "personal", note: "no rule: the default profile" },
];

const PALETTE: Record<Row["profile"], string> = { work: "tb-pal-w", personal: "tb-pal-p" };

function branch(row: Row): string {
  if (row.depth === 0) return "";
  const lead = row.last
    .slice(0, -1)
    .map((l) => (l ? "   " : "│  "))
    .join("");
  return `${lead}${row.last.at(-1) ? "└─ " : "├─ "}`;
}

export function FolderTree() {
  return (
    <DiagramFrame title="The profile that opens each folder" description="A folder tree with the profile that opens each folder">
      <ul className={s.tree}>
        {ROWS.map((row) => (
          <li key={`${row.depth}-${row.name}`} className={s.trow}>
            <span className={s.tname}>
              <span className={s.branch} aria-hidden="true">
                {branch(row)}
              </span>
              <span className={row.rule ? s.rule : undefined}>{row.name}</span>
            </span>
            <span className={`tb-pill tb-pill-a tb-pill-m ${PALETTE[row.profile]} ${s.tpill}`}>{row.profile}</span>
            <span className={s.tnote}>{row.note}</span>
          </li>
        ))}
      </ul>
    </DiagramFrame>
  );
}
