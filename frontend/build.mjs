/**
 * Single-file UI build, adapted from jinpy666/dbx-plugin-ssh
 * (frontend/build.mjs). MIT License, Copyright (c) 2026 jinpy.he.
 * Modified: Svelte plugin instead of Vue.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";

const root = path.dirname(fileURLToPath(import.meta.url));
// Vite stages here, then the inlined single file lands at ../ui/index.html:
// the packaging CLI stages ui/ verbatim and validates ui/index.html as a
// physical file, so ui/ must be the shipped output, not the dev tree.
const temporary = path.join(root, "dist", ".tmp");
const output = path.join(root, "..", "ui");

await build({
  root,
  configFile: false,
  plugins: [svelte(), tailwindcss()],
  base: "./",
  resolve: {
    alias: {
      "@": path.resolve(root, "src"),
      "@shared": path.resolve(root, "../shared/frontend"),
    },
  },
  build: {
    outDir: temporary,
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 10 * 1024 * 1024,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});

let html = await fs.readFile(path.join(temporary, "index.html"), "utf8");
const scriptMatch = html.match(/<script[^>]+src="\.\/([^"]+\.js)"[^>]*><\/script>/);
if (!scriptMatch) throw new Error("Vite output did not contain a JavaScript entry");
const script = await fs.readFile(path.join(temporary, scriptMatch[1]), "utf8");
// Double escape: `</script` prevents early tag close; `<!--` prevents the
// HTML parser from entering comment mode inside the script, which would
// swallow the real closing tag. `\!` equals `!` in JS strings and regexes.
const inlineScript = script.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
html = html.replace(scriptMatch[0], () => `<script type="module">${inlineScript}</script>`);

const styleMatch = html.match(/<link[^>]+href="\.\/([^"]+\.css)"[^>]*>/);
if (styleMatch) {
  const style = await fs.readFile(path.join(temporary, styleMatch[1]), "utf8");
  const inlineStyle = style.replace(/<\/style/gi, "<\\/style");
  html = html.replace(styleMatch[0], () => `<style>${inlineStyle}</style>`);
}

if (html.includes(scriptMatch[0])) {
  throw new Error("Self-contained UI still contains the external JavaScript entry tag");
}
if (styleMatch && html.includes(styleMatch[0])) {
  throw new Error("Self-contained UI still contains the external stylesheet tag");
}
// Count only real tag openings (`<script` followed by whitespace or `>`);
// regex literals and inline HTML template strings in the bundle must not
// count toward the host document's tag structure.
const shell = html.slice(0, html.indexOf('<script type="module">'));
const scriptOpenings = (shell.match(/<script(?=[\s>])/gi) ?? []).length + 1;
const scriptClosings = (html.slice(html.lastIndexOf("</script>"))).match(/<\/script>/gi)?.length ?? 0;
if (scriptOpenings !== 1 || scriptClosings !== 1) {
  throw new Error("Self-contained UI contains an invalid script structure");
}

await fs.mkdir(output, { recursive: true });
await fs.writeFile(path.join(output, "index.html"), html, "utf8");
await fs.rm(temporary, { recursive: true, force: true });
console.log(`Wrote self-contained plugin UI to ${path.join(output, "index.html")}`);
