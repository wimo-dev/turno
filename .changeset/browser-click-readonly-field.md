---
"turno-browser": patch
---

`ELEMENT_READONLY` is for typing only. A click on a read-only field, such as a date field that opens its picker, is diagnosed as on any element: when it fails, the error names what covers the field instead of saying it is read-only.
