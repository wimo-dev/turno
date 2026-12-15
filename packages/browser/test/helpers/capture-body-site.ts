import { createServer } from "node:http";
import { onTestFinished } from "vitest";

/** A page that posts from itself and from frames, fetches bodies of each kind, and gets a session cookie (once released) that /echo repeats. */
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
    else if (/^\/(post.*|psrcdoc|pblank|pframedoc|pdet|pnav|navdone|blank)$/.test(req.url ?? ""))
      send("text/plain", "ok");
    else if (req.url === "/nav")
      // a frame of another site navigates its sibling, of its own site, to about:blank and posts from it
      send(
        "text/html",
        `<iframe name="c1" src="http://localhost:${port}/blank"></iframe><iframe src="http://localhost:${port}/cdrive"></iframe>
        <script>onmessage = () => fetch("/navdone")</script>`,
      );
    else if (req.url === "/cdrive")
      send(
        "text/html",
        `<script>const w = parent.frames.c1; const step = () => { let at; try { at = w.location.href } catch { return setTimeout(step, 50) }
        if (at.endsWith("/blank")) w.location = "about:blank";
        if (at !== "about:blank" || w.document.readyState !== "complete") return setTimeout(step, 50);
        w.fetch("http://127.0.0.1:${port}/pnav",{method:"POST",body:"from-c-navblank"}).finally(() => parent.postMessage(1, "*")) }; step()</script>`,
      );
    else if (req.url === "/top") send("text/html", `<iframe src="http://localhost:${port}/framedtop"></iframe>`);
    else if (req.url === "/framedtop" || req.url === "/framedchild")
      // a frame of another site posts into the top page, or into its own child of the top page's site, as does its srcdoc frame
      send(
        "text/html",
        `<form method="post" target="${req.url === "/framedtop" ? "_top" : "c"}" action="http://127.0.0.1:${port}/post${req.url.slice(7)}"><input name="n" value="sent"></form>
        <iframe name="c" src="http://127.0.0.1:${port}/blank" onload="if (!window.sent) { window.sent = 1; document.forms[0].submit() }"></iframe>
        <iframe srcdoc="<script>fetch('http://127.0.0.1:${port}/pframedoc',{method:'POST',body:'from its srcdoc'})</script>"></iframe>`,
      );
    else if (req.url === "/framed")
      // a frame of another site posts to its own, then to the top page's
      send(
        "text/html",
        `<form method="post" action="http://127.0.0.1:${port}/postframe"><input name="note" value="from the frame"></form>
        <script>fetch("/post",{method:"POST",body:"from the frame"}).then(() => document.forms[0].submit())</script>`,
      );
    else
      send(
        "text/html",
        `<form target="t" method="post" action="http://localhost:${port}/postto"><input name="n" value="to a frame"></form>
        <iframe name="t" src="/blank" onload="if (!window.sent) { window.sent = 1; document.forms[0].submit() }"></iframe>
        <iframe src="http://localhost:${port}/framed"></iframe><iframe src="http://localhost:${port}/framedchild"></iframe>
        <iframe srcdoc="<script>fetch('/psrcdoc',{method:'POST',body:'from srcdoc'}); for (const t = Date.now(); Date.now() - t < 500; );</script>"></iframe>
        <script>fetch("/post",{method:"POST",body:"from the page"});
        document.body.appendChild(document.createElement("iframe")).contentWindow.fetch("/pblank",{method:"POST",body:"from blank"});
        const d = document.body.appendChild(document.createElement("iframe")); d.contentWindow.fetch("/pdet",{method:"POST",body:"from-detached"}); d.remove();
        fetch("/postsplit",{method:"POST",body:"${"z".repeat(cut - 8)} Kq4vT9xLm2Wp8Rz5 end"}); fetch("/big"); fetch("/postq?access_token=Tk7aB3"); fetch("/split"); fetch("/splitcookie"); fetch("/png");
        fetch("/splitwide"); fetch("/shrink");
        fetch("/set").then(() => fetch("/echo"));</script>`,
      );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/`, release: () => release() };
}
