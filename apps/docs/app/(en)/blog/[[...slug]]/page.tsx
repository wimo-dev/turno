import { DocsPageView, pageMetadata, pageParams } from "@/components/routes/docs-page";

export const dynamicParams = false;

// content/blog is served here: the loader's slugs start with "blog".
export default async function Page({ params }: PageProps<"/blog/[[...slug]]">) {
  const { slug = [] } = await params;
  return <DocsPageView lang="en" slugs={["blog", ...slug]} />;
}

export function generateStaticParams() {
  return pageParams("en", "blog");
}

export async function generateMetadata({ params }: PageProps<"/blog/[[...slug]]">) {
  const { slug = [] } = await params;
  return pageMetadata("en", ["blog", ...slug]);
}
