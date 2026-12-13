---
"turno-browser": patch
---

A person step (`browser_request_human`) now ends when the person hands the browser back while a page of the step's tab family shows a dialog (an alert, a confirm). The dialog holds every script of the tab, the banner's reads too, so the step used to stay open, with every call held, until someone answered it. Handing back, closing the tab, cancelling and the timeout now end the step while the page shows a dialog. The result says which page shows it (the step's tab, or another page of its family with its URL), with its kind and message (withheld when the page holds values `browser_login` filled), for the agent to answer with `browser_handle_dialog`, and the banner goes once it is answered.
