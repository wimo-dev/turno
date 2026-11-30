import { BlogPageView, blogMetadata } from "@/components/routes/blog";
import { pageParams, withPageLinks } from "@/components/routes/docs-page";

export const dynamicParams = false;

// content/blog is served here: the loader's slugs start with "blog".
export default async function Page({ params }: PageProps<"/es/blog/[[...slug]]">) {
  const { slug = [] } = await params;
  return <BlogPageView lang="es" slugs={["blog", ...slug]} />;
}

export function generateStaticParams() {
  return pageParams("es", "blog");
}

export async function generateMetadata({ params }: PageProps<"/es/blog/[[...slug]]">) {
  const { slug = [] } = await params;
  const slugs = ["blog", ...slug];
  // The links go on last, over the post's own card: a Spanish address that shows the English post
  // gives the English address as its canonical and its og:url.
  return withPageLinks(blogMetadata("es", slugs), "es", slugs);
}
