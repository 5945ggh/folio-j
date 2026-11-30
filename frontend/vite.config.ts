import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.FOLIO_API_TARGET ?? "http://127.0.0.1:8010";
const devPort = Number(process.env.FOLIO_DEV_PORT ?? "5187");

// Local file operations require the browser Origin and forwarded Host to match.
const proxy = { "/api": { target: apiTarget, changeOrigin: false } };

export default defineConfig({
	plugins: [react(), tailwindcss()],
	server: {
		host: "127.0.0.1",
		port: devPort,
		strictPort: true,
		proxy,
	},
	preview: {
		host: "127.0.0.1",
		port: 4173,
		strictPort: true,
		proxy,
	},
});
