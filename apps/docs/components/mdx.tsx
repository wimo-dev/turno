import { Step, Steps } from "fumadocs-ui/components/steps";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import { Callout, Card, Cards } from "@/components/docs/cards";
import { DocsPre } from "@/components/docs/code-block";
import { FindingFilter } from "@/components/docs/finding-filter";
import { BrowserLayers } from "@/components/diagrams/browser-layers";
import { EngineCards } from "@/components/diagrams/engine-cards";
import { FlowReplay } from "@/components/diagrams/flow-replay";
import { FolderTree } from "@/components/diagrams/folder-tree";
import { GatewayDiagram } from "@/components/diagrams/gateway";
import { IdentityProfiles } from "@/components/diagrams/identity-profiles";
import { MachineBoundary } from "@/components/diagrams/machine-boundary";
import { PolicyEffect } from "@/components/diagrams/policy-effect";
import { ScopeTree } from "@/components/diagrams/scope-tree";
import { SharedTabs } from "@/components/diagrams/shared-tabs";
import { SnapshotTokens } from "@/components/diagrams/snapshot-tokens";
import { StatusLine } from "@/components/diagrams/status-line";
import { TabLifecycle } from "@/components/diagrams/tab-lifecycle";
import { TabMemory } from "@/components/diagrams/tab-memory";
import { VaultSignIn } from "@/components/diagrams/vault-sign-in";
import { PostList } from "@/components/blog/post-list";
import { Install } from "@/components/install";
import { Recording } from "@/components/recording";
import { Highlight } from "@/components/releases/highlight";
import { ReleaseList } from "@/components/releases/release-list";
import { Upgrade } from "@/components/releases/upgrade";

const MdxImage = defaultMdxComponents.img;

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    // The site has a handful of images, so they load with the page: a lazy one stays blank in
    // print and in full-page captures until it is scrolled to.
    img: (props: ComponentProps<typeof MdxImage>) => <MdxImage {...props} loading="eager" />,
    // Fenced code as the canvas draws it: the dark block for commands and files, the light one
    // for what a command prints (components/docs/code-block.tsx).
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
    Recording,
    GatewayDiagram,
    FolderTree,
    StatusLine,
    ScopeTree,
    // Figures of the browser pages (content/docs/browser).
    IdentityProfiles,
    TabLifecycle,
    TabMemory,
    VaultSignIn,
    SnapshotTokens,
    FlowReplay,
    SharedTabs,
    PolicyEffect,
    EngineCards,
    MachineBoundary,
    BrowserLayers,
    // Release pages (content/releases; docs/RELEASING.md).
    ReleaseList,
    Highlight,
    Upgrade,
    // The blog (content/blog; docs/BLOG.md). Its figures and data (Figure, Compare, Bench,
    // Aside) are registered by the blog's own pages only (components/blog/prose.tsx), since
    // their styles load with the blog's layout.
    PostList,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
