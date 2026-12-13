---
"turno-browser": patch
---

A compact snapshot keeps every option of a select, such as `option "A" [selected]` under `combobox "Vehicle class"`, and every element without a ref that shows a state (`[selected]`, `[checked]`, `[pressed]`, `[expanded]`, `[disabled]`, `[active]`, `[invalid]`, or a field's value), even when the control's name holds its text. Before, a line without a ref whose text was found anywhere in the control's name, even inside a word, was dropped with its state, so the agent could not see a select's choices or which one was selected. Other text now repeats a name only when it is made of whole words of it, in a row.
