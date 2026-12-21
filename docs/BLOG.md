# Writing a blog post

Each product has its own blog at `/blog` on its own site: turno browser's on turno.wimo.dev
(`apps/docs`) and turno's on turno-cli.wimo.dev (`apps/cli-site`). Each holds technical notes
from building its product: measurements, bugs and the decisions behind a change. A post is one
file; the list, the feed (`/blog/feed.xml`), `llms.txt`, the Markdown copy of the page (its URL
plus `.md`), the social card and the links from release pages all come from its frontmatter.

## Which blog

The `product` field picks the blog: a post with `product: browser` goes to `apps/docs`, and one
with `product: cli` to `apps/cli-site`. A post about both tools leaves `product` out and goes to
the blog of the product its title names first. Links from a post to the other site's pages can be
written as paths (`/docs/concepts/gateway`, `/releases/browser/0-21-1`): each site points them
at the other site when it builds. A post's images are always on its own site.

## The file

`content/blog/<slug>.mdx` in the app of its blog, directly in that folder (no subfolders). The
slug is the URL, `/blog/<slug>`: lowercase letters and digits joined by single dashes, like
`faster-snapshots.mdx`, with no date in the name. A Spanish translation is `<slug>.es.mdx` next
to it and is served at `/es/blog/<slug>`; without one, `/es/blog/<slug>` shows the English post
under a note that says so.

Images go in `public/blog/<slug>/` of the same app and are linked from the post as
`/blog/<slug>/<name>.png`.

## Frontmatter

```yaml
---
title: The highlight that drew at twice its place
description: One or two sentences that say what the post finds.
date: 2026-11-30
tags: [debugging]
product: browser
releases: ["turno-browser@0.12.1"]
measured: 2026-11-28
method: https://github.com/wimo-dev/turno/blob/main/BENCHMARKS.md
environment: Apple M3 MacBook, macOS 27.2.1, Chrome 158
stat:
  value: 2x
  label: where the box landed on a Retina screen
changes:
  - date: 2026-12-02
    note: The table of the four rectangles now gives the page zoom of each run.
---
```

- `title`: required.
- `description`: required, one or two sentences. It is the summary in the list, the feed and search results.
- `date`: required, `YYYY-MM-DD`, the day the post was published. A date after the day of the
  build (in UTC) fails the build.
- `changes`: optional, what changed in substance after the post was published, oldest first:
  each item has a `date` (`YYYY-MM-DD`, not before `date` and not after the day of the build in
  UTC, or the build fails) and a `note` of one sentence. The last one is the day the post
  counts as updated (in the feed, the structured data, `llms.txt` and the line under the title).
  A typo fix is not a change. There is no `updated` field.
- `tags`: required, at least one of `performance`, `debugging`, `benchmarks`, `research`, `design`
  (`design` on turno browser's blog only). The list lives in `TAGS` in `lib/blog-frontmatter.ts`
  of each app; a new tag is one line there.
- `product`: optional, `cli` or `browser`, and it picks the blog (see [Which blog](#which-blog)).
  Leave it out when the post is about both tools or neither.
- `releases`: optional, the releases the post is about, as git tags (`turno-browser@0.12.1`).
- `measured` and `method`: both or neither. `measured` is the day the post's numbers were
  taken; `method` is where the way they were taken is written down: a path on either site
  (`/docs/...`, pointed at the other site when that one owns it) or an `https://` URL.
- `environment`: optional, only with `measured`. The machine, system and browser the numbers
  were taken on, in at most 120 characters.
- `stat`: optional, the post's headline number, shown large in the list of posts and on the
  social card (on turno browser's blog, `apps/docs/components/og/card.tsx`, in the palette of
  the post's first tag) instead of a picture. `value` is a string of at most 8 characters (`2x`,
  `14.5k`, `-82%`); `label` says what it counts in at most 60 characters.

There is no `author` field: every post is by William Monroy (`AUTHOR` in the same file), and
the build fails if a post names another. A wrong value of any field fails the build with the
file and the field, and so does a key that is not one of the fields above (or Fumadocs' own
page fields, such as `icon`), so a typo cannot pass unnoticed. There is no `draft` field: an
unfinished post stays on its branch until it is ready.

## On the page

The text is Markdown; these parts of it have their own look on the blog:

- Code fences take a file name and mark lines with comments that do not show on the page:

  ````md
  ```ts title="packages/browser/src/agent-cursor-cdp.ts"
  return (zoom * zoom) / perCss; // [!code highlight]
  if (last && sameShape(last.row, row)) last.count++; // [!code --]
  if (last && sameShape(last.row, row) && !row.focused) last.count++; // [!code ++]
  ```
  ````

  The language shows over the code. Copying a `sh` block leaves out the `$` of a prompt, and
  copying a diff leaves out the removed lines.
- A table column aligned right (`---:`) is a column of numbers: set in mono with figures that
  line up.
- An image on its own line becomes a numbered figure, and its alt text is the caption, so the
  alt text is a full description.
- A blockquote is a pull quote: one or two sentences from the post itself.
- A block can be wider than the text: `<div data-width="wide">` or `<div data-width="full">`.
  What each does depends on the width of the window:
  - 1240px and wider: `wide` reaches into the margin on the right of the text; `full` spans the
    text, the margin and the rail.
  - 900px to 1239px, where there is no margin: `wide` is the width of the text; `full` spans the
    text and the rail on its right.
  - Under 900px, where the rail becomes a bar under the header: both are the width of the text.

## Figures and data

Four components, written as JSX in the post, show what a post found: images, before and after,
measurements and notes in the margin. They draw text and boxes, not pictures of text, so they
stay sharp, follow the light and dark theme, can be selected and translated, and fit a phone.
They live in `components/blog/` of each app, with their styles in its `app/blog-figures.css`.
They work in posts only: the blog's pages register them (`components/blog/prose.tsx`) and load
their styles, and a docs or release page does neither. A wrong prop fails the build with the
component and the field.

Each figure takes `size`: `text` (the default, the width of the text), `wide` or `full`, which
behave at each window width as the `data-width` blocks above. Each takes `caption`, text or JSX, under a numbered label (FIG. 1).

### Figure

An image, or a drawing made of HTML, as a numbered figure. An image opens at full size with a
click, Enter or Space; `width` and `height` are its pixels, so the page keeps its place while it
loads. `dark` is the same image for the dark theme, at the same size. `frame={false}` drops the
hairline around it.

```mdx
<Figure
  src="/blog/faster-snapshots/tree.png"
  dark="/blog/faster-snapshots/tree-dark.png"
  alt="The accessibility tree of the page, folded from 412 nodes to 96"
  width={1645}
  height={1155}
  size="wide"
  caption="The same page before and after folding."
/>
```

With children instead of `src`, the children are the figure, in the same frame and with the same
caption: `<Figure caption="Where a request goes."><div>...</div></Figure>`.

### Compare

Two screenshots of the same thing, before and after a change, split by a divider the reader
drags (or moves with the arrow keys). Before, Split and After show either one whole, and either
opens at full size. Both images have the same size. `alt` says what both show; `beforeLabel` and
`afterLabel` default to Before and After (Antes and Después under `/es`); `start` is where the
divider begins, in percent.

```mdx
<Compare
  before="/blog/highlight-at-twice-its-place/before.png"
  after="/blog/highlight-at-twice-its-place/after.png"
  beforeLabel="0.12.0"
  afterLabel="0.12.1"
  alt="The sign-in form while the agent types into Username"
  width={1645}
  height={1155}
  caption="The same field, before and after the fix."
/>
```

### Bench

Measured results as bars on an axis, with the exact values, how and when they were taken, and a
table of the same numbers ("View data"). `better` is `lower` or `higher` (or `none` when the rows are parts of one thing and not rivals); the best row is drawn
in the accent of the post's palette and a row with `tone: "base"` is the baseline the others are compared with ("2.2x less"). With
exactly two rows the one that is not the best is the baseline. `scale="log"` is for values that
span decades; a row's `min` and `max` draw the spread of its runs, and a row with `min` and `max` but no `value` is a range, drawn from one to the other with no point. With `unit` `ms` or `s` and no
value over 10 seconds, "Replay in real time" grows each bar for exactly the time it measured.

`method` (one sentence) and `measured` (`YYYY-MM-DD`) are required: a number comes with how and
when it was taken. `env`, `runs` and `reproduce` (an `https://` URL or a site path) are optional.

```mdx
<Bench
  title="Snapshot size on a GitHub repository page"
  unit="tokens"
  better="lower"
  rows={[
    { label: "compact", note: "turno-browser 0.12.1", value: 10001 },
    { label: "Playwright's original", note: "@playwright/mcp", value: 21624, tone: "base" },
  ]}
  method="One snapshot of the same page in each format; tokens are bytes divided by 4."
  env="Apple M3, macOS 27.2.1, Chrome 158"
  runs="median of 5"
  measured="2026-11-28"
  reproduce="https://github.com/wimo-dev/turno/blob/main/BENCHMARKS.md"
/>
```

### Aside

A note on the paragraph above it. On a wide screen it sits in the right margin, level with that
paragraph, and a wide or full figure after it starts below it; on a narrower screen it is a small
box right after the paragraph. `label` is the word on top, Note by default (Nota under
`/es`).

```mdx
The metrics are read on every draw, not once.

<Aside label="Why every time">
A window can be dragged to another screen, and a page can be zoomed at any moment.
</Aside>
```

## Posts and releases

A post lists the releases it is about in `releases`. Its page links each one to its release page,
or to the GitHub release when the package has no page there (turno-core, turno-fonts). Each
release page then shows the post under "From the blog", with no edit to the release's own file.
To link a release from inside the text, use its site path: `/releases/browser/0-12-1`.

## Rules

- A post states only what is in the published npm version. A change that is merged but not
  released does not go in a post yet.
- Every number comes with its method and the day it was measured: `measured` and `method` in the
  frontmatter, and a sentence in the text that says how and when, so a reader can repeat it.
- Shell examples never put a comment on the same line as a command. A comment goes on its own
  line above, or in the text:

  ```sh
  # The version that the numbers below were measured with
  turno-browser --version
  ```

- The writing rules of the repository apply, as stated in [AGENTS.md](../AGENTS.md) and
  [CONTRIBUTING.md](../CONTRIBUTING.md#rules-for-changes).
- The only author is William Monroy.

Preview with `pnpm docs:dev` (turno browser's blog) or `pnpm cli-site:dev` (turno's), then open
`/blog`. `pnpm docs:check` and `pnpm cli-site:check` build each site and check every link, the
blog included.
