---
"turno-browser": patch
---

In attach mode, your own tabs keep working as they do without turno. Chrome keeps its own download settings, so a file you download goes to your download folder under its own name; the agent's downloads go there too, and the tool result that started one names the file and says that `chrome://downloads` lists it. Your tabs keep their color scheme and other media settings. In your tabs the agent has not selected, a "Choose file" dialog opens for you as usual, and their console messages stay out of the agent's console log. When a page closes the agent's tab again after a tab of the agent's was current, the result explains it again for your tab that becomes current.
