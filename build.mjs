import { build } from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const common = { bundle: true, format: "iife", platform: "browser", target: "es2017", legalComments: "none" };
await mkdir("dist", { recursive: true });
const [worker] = await Promise.all([
  build({ ...common, entryPoints: ["pdf-worker.js"], write: false, minify: true }),
  build({ ...common, entryPoints: ["code.js"], outfile: "dist/code.js" })
]);
const runtime = await build({ ...common, entryPoints: ["ui-runtime.js"], write: false,
  globalName: "OpaquePdfRuntime", minify: true,
  define: { __PDF_WORKER_SOURCE__: JSON.stringify(worker.outputFiles[0].text) } });
const template = await readFile("ui.html", "utf8");
const marker = "<!-- PDF_RUNTIME -->";
if (!template.includes(marker)) throw new Error("Missing UI runtime marker.");
const script = runtime.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
await writeFile("dist/ui.html", template.replace(marker, () => `<script>${script}</script>`));
console.log("Built Figma controller and self-contained UI/worker PDF runtime.");
