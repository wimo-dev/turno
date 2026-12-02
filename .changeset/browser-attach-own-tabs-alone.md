---
"turno-browser": patch
---

In attach mode, turno changes less in your own tabs. Chrome keeps its own download settings, so a file you download goes to your download folder under its own name; the agent's downloads go there too, and the tool result that started one names the file and says that `chrome://downloads` lists it. Your tabs keep their color scheme and other media settings. In your tabs the agent has not selected, a "Choose file" dialog opens for you as usual, and their console messages stay out of the agent's console log. While turno is connected, every tab still reports that it has focus, even in the background, so a chat or mail site may treat new messages there as seen; the docs say so. When a page closes the agent's tab again after a tab of the agent's was current, the result explains it again for your tab that becomes current.
