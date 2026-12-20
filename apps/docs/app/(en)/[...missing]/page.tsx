import { notFound } from "next/navigation";

/* Any address under this language that no route holds: the language's own 404 (not-found.tsx beside the layout). */
export default function Missing() {
  notFound();
}
