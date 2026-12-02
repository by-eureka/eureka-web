import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";

// Three pages: the landing page, the workbench at /app/ (a single-page app with its own routes:
// /app/prove, /app/runs, /app/files/<id>, ...) and the 404 page. In production Caddy serves
// app/index.html for every /app/* path, and this small plugin does the same for the dev server.
function workbenchFallback() {
    return {
        name: "app-fallback",
        configureServer(server) {
            server.middlewares.use((req, _res, next) => {
                const url = req.url.split("?")[0];
                if ((url.startsWith("/app/docs/") || /^\/app\/(?!index\.html$)[^.]*$/.test(url)) && url !== "/app/") req.url = "/app/index.html";
                next();
            });
        },
    };
}

export default defineConfig({
    plugins: [svelte(), tailwindcss(), workbenchFallback()],
    build: {
        rollupOptions: {
            input: { main: "index.html", app: "app/index.html", notFound: "404.html" },
        },
    },
});
