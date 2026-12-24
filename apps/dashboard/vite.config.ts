import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173 },
  // three.js is large but loads on its own, after the page is usable.
  build: { chunkSizeWarningLimit: 2200 },
});
