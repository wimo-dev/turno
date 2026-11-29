import type { ReactNode } from "react";
import { BlogLayoutView } from "@/components/routes/blog";

export default function Layout({ children }: { children: ReactNode }) {
  return <BlogLayoutView lang="en">{children}</BlogLayoutView>;
}
