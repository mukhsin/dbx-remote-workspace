import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Shared modules (../shared/frontend) are vendored plugin primitives tested
// in place; the alias mirrors vite.config.ts so tests import "@shared/...".
const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": `${root}src`,
      "@shared": `${root}../shared/frontend`,
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
});
