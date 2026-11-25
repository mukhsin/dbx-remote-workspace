import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [svelte(), tailwindcss()],
  base: "./",
  resolve: {
    alias: {
      "@": `${root}src`,
      "@shared": `${root}../shared/frontend`,
    },
  },
});
