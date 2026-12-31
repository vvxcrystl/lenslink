import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:4748",
      "/ws": {
        target: "ws://127.0.0.1:4748",
        ws: true,
      },
      "/snapshots": "http://127.0.0.1:4748",
    },
  },
});
