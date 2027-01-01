// Local preview only. Never serve the project root or change the built plugin.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const routes = new Map([
  ["/", "./index.html"],
  ["/index.html", "./index.html"],
  ["/ui.html", "../dist/ui.html"],
]);
createServer(async (req, res) => {
  const path = routes.get(req.url.split("?")[0]);
  if (!path) return res.writeHead(404).end();
  try {
    const html = await readFile(new URL(path, import.meta.url));
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "SAMEORIGIN",
    }).end(html);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" })
      .end("预览文件缺失，请先运行 pnpm run build。");
  }
}).listen(54500, "127.0.0.1", () => console.log("http://127.0.0.1:54500/index.html"));
