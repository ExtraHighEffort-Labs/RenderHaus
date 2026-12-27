import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// The dashboard is served by the H3 Studio server (src/server) from dist/web.
// `npm run dev:web` proxies /api and /files to a running server on :4310.
export default defineConfig({
  root: "src/web",
  plugins: [react()],
  define: { __RENDERHAUS_VERSION__: JSON.stringify(version) },
  build: { outDir: "../../dist/web", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    proxy: { "/api": "http://127.0.0.1:4310", "/files": "http://127.0.0.1:4310" },
  },
});
