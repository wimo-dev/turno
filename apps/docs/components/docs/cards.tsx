import Link from "next/link";
import type { ReactNode } from "react";

/**
 * Cards and callouts in the canvas look (the .card and .note of the docs boards), with the props
 * of Fumadocs' own (`<Card title href description>`, `<Callout title type>`), so the MDX pages do
 * not change. Styles: app/docs-theme.css and the tb-card primitive of app/brand.css.
 */
export function Cards({ children }: { children: ReactNode }) {
  return <div className="d-cards tb-stg not-prose">{children}</div>;
}

export function Card({ title, description, href, children }: { title: ReactNode; description?: ReactNode; href?: string; children?: ReactNode; icon?: ReactNode }) {
  const body = (
    <>
      <span className="tb-card-t d-card-title">
        {title}
        {href ? (
          <span aria-hidden className="d-card-arrow">
            →
          </span>
        ) : null}
      </span>
      {description ? <span className="tb-card-d">{description}</span> : null}
      {children ? <span className="tb-card-d">{children}</span> : null}
    </>
  );
  if (!href) return <div className="tb-card d-card">{body}</div>;
  const external = /^[a-z]+:/i.test(href);
  return external ? (
    <a href={href} className="tb-card d-card" rel="noreferrer noopener">
      {body}
    </a>
  ) : (
    <Link href={href} className="tb-card d-card">
      {body}
    </Link>
  );
}

type CalloutType = "info" | "tip" | "warn" | "warning" | "error" | "success" | "idea";

const INFO = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <circle cx="8" cy="8" r="6.3" />
    <path d="M8 7.3v3.7M8 4.9v.2" />
  </svg>
);

const WARN = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2.2 14.4 13.4H1.6Z" />
    <path d="M8 6.6v3M8 11.6v.2" />
  </svg>
);

/**
 * A note beside the text: the accent's tint for information, the warning's tint for what needs
 * care (`warn`, `warning`, `error`), each with its sign in a rounded square. The d-callout
 * classes stay for the blog, which draws callouts its own way (app/blog.css).
 */
export function Callout({ title, type = "info", children }: { title?: ReactNode; type?: CalloutType; children?: ReactNode; icon?: ReactNode }) {
  const strong = type === "warn" || type === "warning" || type === "error";
  return (
    <aside className={`d-note d-callout ${strong ? "d-note-warn d-callout-strong" : "d-note-info"}`}>
      <span aria-hidden className="d-note-sign">
        {strong ? WARN : INFO}
      </span>
      {title ? <p className="d-note-title d-callout-title">{title}</p> : null}
      <div className="d-note-body d-callout-body">{children}</div>
    </aside>
  );
}
