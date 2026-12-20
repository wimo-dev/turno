import { Newsreader } from "next/font/google";

/*
 * The reading face of the blog, self-hosted at build time and loaded only by the blog's layout
 * (components/routes/blog.tsx): a variable serif with an optical size axis, so the 19px text and
 * the 56px title each get the cut drawn for their size. Geist stays for headings, labels and code.
 */
export const newsreader = Newsreader({
  subsets: ["latin"],
  style: ["normal", "italic"],
  axes: ["opsz"],
  display: "swap",
  variable: "--font-newsreader",
});
