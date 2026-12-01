// Bundles the UI into ui/dist (Tauri's frontendDist).
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const dist = join(root, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/main.js")],
  outdir: dist,
  splitting: true,
  format: "esm",
  target: "browser",
  minify: !process.argv.includes("--dev"),
  naming: "[name].[ext]",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const cssFiles = ["tokens.css", "base.css", "components.css", "pages.css", "player.css", "mobile.css", "tv.css"];
let css = "";
for (const f of cssFiles) css += (await readFile(join(root, "styles", f), "utf8")) + "\n";
await writeFile(join(dist, "app.css"), css);
await cp(join(root, "fonts"), join(dist, "fonts"), { recursive: true, filter: (src) => !src.includes("hanken") });
await cp(join(root, "index.html"), join(dist, "index.html"));
console.log(`built ${result.outputs.length} files -> ${dist}`);
