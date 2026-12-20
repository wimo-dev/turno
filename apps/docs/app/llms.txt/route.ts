import { docsLlms } from "@/lib/source";

export const revalidate = false;

const INTRO = `# turno browser

> A browser your agents use with your accounts. It signs in with your passwords, codes and passkeys without showing them to the model, and leaves the clicks that matter to you.

Every page is also served as Markdown: add .md to its URL (for example /docs/browser/actions.md).
The whole documentation in one file: /llms-full.txt

`;

export function GET() {
  return new Response(INTRO + docsLlms.index(), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
