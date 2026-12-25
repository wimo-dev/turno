---
"turno-browser": minor
---

`presence: fast` (and the deprecated `cursor: off`) still adds nothing to the page and draws nothing while the agent works, but now shows the three states that need a person, as the other levels do: a still light with its badge, `your turn` on the page of the step, `you have the controls` on the page the last call worked on, `looks stuck` on the stuck session's last page. No flash, no pulse, no turn. In a headless Chrome nobody is watching, nothing is drawn, as before.
