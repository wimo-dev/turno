import { Step, Steps } from "fumadocs-ui/components/steps";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import { Callout, Card, Cards } from "@/components/docs/cards";
import { DocsPre } from "@/components/docs/docs-pre";
import { FindingFilter } from "@/components/docs/finding-filter";
import { Anatomy } from "@/components/diagrams/anatomy";
import { Boundary } from "@/components/diagrams/boundary";
import { BrowserLayers } from "@/components/diagrams/browser-layers";
import { Choice } from "@/components/diagrams/choice";
import { EngineCards } from "@/components/diagrams/engine-cards";
import { FlowReplay } from "@/components/diagrams/flow-replay";
import { Figure } from "@/components/diagrams/frame";
import { Handoff } from "@/components/diagrams/handoff";
import { IdentityProfiles } from "@/components/diagrams/identity-profiles";
import { MachineBoundary } from "@/components/diagrams/machine-boundary";
import { Matrix } from "@/components/diagrams/matrix";
import { PolicyEffect } from "@/components/diagrams/policy-effect";
import { Presence } from "@/components/diagrams/presence";
import { Sessions } from "@/components/diagrams/sessions";
import { SharedTabs } from "@/components/diagrams/shared-tabs";
import { SnapshotTokens } from "@/components/diagrams/snapshot-tokens";
import { States } from "@/components/diagrams/states";
import { TabLifecycle } from "@/components/diagrams/tab-lifecycle";
import { TabMemory } from "@/components/diagrams/tab-memory";
import { TimeScale } from "@/components/diagrams/time-scale";
import { VaultSignIn } from "@/components/diagrams/vault-sign-in";
import { PostList } from "@/components/blog/post-list";
import { Install } from "@/components/install";
import { Highlight } from "@/components/releases/highlight";
import { ReleaseList } from "@/components/releases/release-list";
import { Upgrade } from "@/components/releases/upgrade";
import { openHyphensIn } from "@/components/docs/head-parts";

const MdxImage = defaultMdxComponents.img;
const MdxH2 = defaultMdxComponents.h2;

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    // The site has a handful of images, so they load with the page: a lazy one stays blank in
    // print and in full-page captures until it is scrolled to.
    img: (props: ComponentProps<typeof MdxImage>) => <MdxImage {...props} loading="eager" />,
    // A section heading is set in the display face: its hyphens get their air (openHyphensIn).
    // The id, the link to it and the contents rail come from the source, so they stay the same.
    h2: (props: ComponentProps<typeof MdxH2>) => <MdxH2 {...props}>{openHyphensIn(props.children)}</MdxH2>,
    // Fenced code: the dark block for commands and files, the light one
    // for what a command prints (components/docs/docs-pre.tsx).
    pre: DocsPre,
    // Cards and callouts in the site's own look (components/docs/cards.tsx), same props.
    Card,
    Cards,
    Callout,
    FindingFilter,
    Tab,
    Tabs,
    Step,
    Steps,
    Install,
    // The kit of the docs figures: the frame and the forms that go inside it. Their words come
    // from the page. The blog has a Figure of its own, which wins on its pages.
    Figure,
    Handoff,
    Boundary,
    Choice,
    States,
    TimeScale,
    Sessions,
    Matrix,
    Anatomy,
    Presence,
    // Figures of the browser pages that carry their own words (content/docs/browser).
    IdentityProfiles,
    TabLifecycle,
    TabMemory,
    // No page shows it now; it stays so that an MDX page that names it keeps working.
    VaultSignIn,
    SnapshotTokens,
    FlowReplay,
    // No page shows it now either: sharing.mdx draws its sessions with Sessions.
    SharedTabs,
    PolicyEffect,
    EngineCards,
    // No page shows it now: what-leaves-your-machine.mdx draws its ways out with Boundary.
    MachineBoundary,
    BrowserLayers,
    // Release pages (content/releases; docs/RELEASING.md).
    ReleaseList,
    Highlight,
    Upgrade,
    // The blog (content/blog; docs/BLOG.md). Its figures and data (its own Figure, Compare,
    // Bench, Aside) are registered by the blog's own pages only (components/blog/prose.tsx), since
    // their styles load with the blog's layout.
    PostList,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
