import { createServer } from "node:http";
import { onTestFinished } from "vitest";

/** A page that fetches bodies of each kind, and gets a session cookie (once released) that /echo repeats. */
export async function bodySite() {
  let release = () => {};
  const cut = 256 * 1024;
  const server = createServer((req, res) => {
    const send = (t: string, body: string | Buffer) => res.setHeader("content-type", t).end(body);
    if (req.url === "/set")
      release = () => {
        res.setHeader("set-cookie", "sid=Kq4vT9xLm2Wp8Rz5; HttpOnly");
        send("application/json", '{"access_token":"Tk7aB3","note":"kept"}');
      };
    else if (req.url === "/echo") send("text/plain", `seen ${req.headers.cookie?.split("=")[1]}`);
    else if (req.url === "/big") send("text/plain", "b".repeat(3 * 1024 * 1024));
    else if (req.url === "/split")
      send("application/json", `{"pad":"${"x".repeat(cut - 30)}","access_token":"Tk7aB3"}`);
    else if (req.url === "/splitcookie") send("text/plain", `${"y".repeat(cut - 8)} Kq4vT9xLm2Wp8Rz5 end`);
    else if (req.url === "/splitwide")
      send("text/plain; charset=utf-8", `${"€".repeat((cut + 65_528) / 3)}x Kq4vT9xLm2Wp8Rz5 end`);
    else if (req.url === "/shrink")
      send(
        "text/plain",
        `${"Kq4vT9xLm2Wp8Rz5 ".repeat(9000)}${"y".repeat(cut - 87_500)} {"password":"part value&${"z".repeat(80)}"}`,
      );
    else if (req.url === "/png") send("image/png", Buffer.alloc(8));
    else
      send(
        "text/html",
        `<script>fetch("/big"); fetch("/split"); fetch("/splitcookie"); fetch("/png");
        fetch("/splitwide"); fetch("/shrink");
        fetch("/set").then(() => fetch("/echo"));</script>`,
      );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/`, release: () => release() };
}
