---
"turno-browser": patch
---

A click on a link that never holds still now says where the link goes: `ELEMENT_NOT_STABLE: link "Continue" (a#go), e3 (a link to https://…/next?step=2&token=[masked:…]) kept moving, …`. The address is masked as in a snapshot. When turno did not click it either, the error now says the link kept moving, instead of "probably moving or covered for a moment".
