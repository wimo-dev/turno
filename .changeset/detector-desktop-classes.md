---
"turno-browser": patch
---

The challenge detector reads an element's classes as a desktop window does: for display and for visibility apart, the class of the widest breakpoint that still applies at 1280 pixels wins. A class shown only on narrower screens (`visible-md`), hidden again at a wider breakpoint (`md:block lg:hidden`, `d-md-block d-lg-none`) or hidden from some width on (`md:hidden`, `d-md-none`, `hidden-lg`) counts as hidden, and the breakpoint spellings `min-[900px]:`, `min-md:`, `@md:` and the important mark (`!md:block`, `md:!block`, `md:block!`) show an element as `md:block` does. On 47 saved pages from real sign-in flows no verdict changed.
