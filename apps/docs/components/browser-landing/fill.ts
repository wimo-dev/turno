/**
 * Fills the {name} placeholders of a string of copy.ts. Its own module so client components can
 * use it without taking the whole copy into the browser bundle (they import only its types).
 */
export function fill(text: string, values: Partial<Record<string, string>>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}
