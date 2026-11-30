import { blogFeed } from "@/lib/feed";

export const revalidate = false;

export function GET() {
  return blogFeed();
}
