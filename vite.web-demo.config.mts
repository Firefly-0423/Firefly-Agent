import { defineConfig, type Plugin } from "vite";
import { cpSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { siteLicenses } from "./scripts/build/site-licenses.mjs";

/**
 * The online demo: the chat UI with in-page fake bridges (src/renderer/web-demo), for the promo site.
 * No public/ directory, so no Live2D model, Cubism core or sticker packs reach the web;
 * only the avatar the UI shows is copied next to the page, and partner portraits are swapped for a stub.
 */
const outDir = resolve(import.meta.dirname, process.env.FIREFLY_WEB_DEMO_OUT_DIR ?? "dist/site/demo");

function copyAvatars(): Plugin {
  return {
    name: "firefly-web-demo-avatars",
    closeBundle() {
      cpSync(resolve(import.meta.dirname, "src/renderer/public/avatars"), resolve(outDir, "web-demo/avatars"), { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), copyAvatars(), siteLicenses({ outDir, title: "Firefly-Agent online demo" })],
  root: resolve(import.meta.dirname, "src/renderer"),
  base: "./",
  publicDir: false,
  resolve: {
    // Partner portraits are other characters' artwork; the demo never shows a delegated partner, so none is published.
    alias: [
      { find: /^.*\/character-portraits$/, replacement: resolve(import.meta.dirname, "src/renderer/web-demo/character-portraits.ts") },
      { find: /^.*\/run-avatar$/, replacement: resolve(import.meta.dirname, "src/renderer/web-demo/run-avatar.ts") },
    ],
  },
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: { input: { "web-demo": resolve(import.meta.dirname, "src/renderer/web-demo/index.html") } },
  },
});
