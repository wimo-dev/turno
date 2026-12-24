---
"turno-browser": patch
---

The challenge detector reads an element's classes as the 1200-pixel window Chrome opens on a desktop: for display and for visibility apart, an important class beats one that is not, then the class of the widest breakpoint that applies wins, and a hiding class wins a tie. A class shown only on narrower screens (`visible-md`), only on paper (`visible-print`) or past 1200 (`xl:block`, `d-xxl-block`), hidden again at a wider breakpoint (`md:block lg:hidden`, `d-md-block d-lg-none`) or hidden from some width on (`md:hidden`, `d-md-none`, `hidden-lg`) counts as hidden, and `min-[900px]:`, `min-md:`, `@md:`, `max-2xl:` and the important mark on the utility (`md:!block`, `md:block!`) show an element as `md:block` does. On 47 saved pages from real sign-in flows no verdict changed.
