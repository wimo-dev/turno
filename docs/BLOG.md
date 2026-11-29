# Writing a blog post

The blog at `/blog` holds technical notes from building turno and turno-browser: measurements,
bugs and the decisions behind a change. A post is one file; the list, the sidebar, the feed
(`/blog/feed.xml`), `llms.txt`, the Markdown copy of the page (its URL plus `.md`), the social
card and the links from release pages all come from its frontmatter.

## The file

`apps/docs/content/blog/<slug>.mdx`, directly in that folder (no subfolders). The slug is the
URL, `/blog/<slug>`: lowercase letters and digits joined by single dashes, like
`faster-snapshots.mdx`, with no date in the name. A Spanish translation is `<slug>.es.mdx` next
to it and is served at `/es/blog/<slug>`; without one, `/es/blog/<slug>` shows the English post
under a note that says so.

Images go in `apps/docs/public/blog/<slug>/` and are linked from the post as
`/blog/<slug>/<name>.png`.

## Frontmatter

```yaml
---
title: The highlight that drew at twice its place
description: One sentence that says what the post finds.
date: 2026-11-30
updated: 2026-12-02
tags: [debugging]
product: browser
releases: ["turno-browser@0.12.1"]
measured: 2026-11-28
method: https://github.com/wimo-dev/turno/blob/main/BENCHMARKS.md
---
```

- `title`: required.
- `description`: required, one sentence. It is the summary in the list, the feed and search results.
- `date`: required, `YYYY-MM-DD`, the day the post was published.
- `updated`: optional, `YYYY-MM-DD`, the day the post last changed in substance. Not before `date`.
- `tags`: required, at least one of `performance`, `debugging`, `benchmarks`, `research`. The
  list lives in `TAGS` in `apps/docs/lib/blog-frontmatter.ts`; a new tag is one line there.
- `product`: optional, `cli` or `browser`. Leave it out when the post is about both tools or
  neither.
- `releases`: optional, the releases the post is about, as git tags (`turno-browser@0.12.1`).
- `measured` and `method`: both or neither. `measured` is the day the post's numbers were
  taken; `method` is where the way they were taken is written down: a path on this site
  (`/docs/...`) or an `https://` URL.

There is no `author` field: every post is by William Monroy (`AUTHOR` in the same file), and
the build fails if a post names another. A wrong value of any field fails the build with the
file and the field.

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

Preview with `pnpm docs:dev`, then open `/blog`. `pnpm docs:check` builds the site and checks
every link, the blog included.
