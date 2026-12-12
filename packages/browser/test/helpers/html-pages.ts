import { spawn } from "node:child_process";
import { once } from "node:events";

/**
 * A local server for tests that need a page with given markup: `url(html)` is a page on
 * 127.0.0.1 that serves exactly that HTML, with an origin of its own as a site's page has (a
 * `data:` document's is opaque, and a policy that turns the script tools off refuses one). Any
 * other path, such as the `/favicon.ico` Chrome asks for, gets an empty 204, so no failed load
 * shows up in the console.
 *
 * The server runs in its own process, so a test that blocks its event loop (a `spawnSync` of
 * the CLI that makes Chrome load one of these pages) does not keep it from answering.
 */
export interface HtmlPages {
  url(html: string): string;
  close(): Promise<void>;
}

const SERVER = `
const { createServer } = require("node:http");
const server = createServer((req, res) => {
  const html = new URL(req.url ?? "/", "http://localhost").searchParams.get("html");
  if (html === null) {
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
});
server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\\n"));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`;

export async function htmlPages(): Promise<HtmlPages> {
  // stdin stays open while the test runs; the server exits when it closes, so it does not
  // outlive a test process that ends without calling close().
  const child = spawn(process.execPath, ["-e", SERVER], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.setEncoding("utf8");
  const port = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`the test page server exited with code ${code}`)));
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      const line = out.indexOf("\n");
      if (line !== -1) resolve(Number(out.slice(0, line)));
    });
  });
  return {
    url: (html) => `http://127.0.0.1:${port}/page?html=${encodeURIComponent(html)}`,
    close: async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
    },
  };
}
