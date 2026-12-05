import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The web app is plain static files served by Caddy, on the same origin as the APIs (no CORS needed).
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: { proxy: { "/api": "http://localhost:8080", "/results": "http://localhost:8080", "/verify": "http://localhost:8080" } },
});
