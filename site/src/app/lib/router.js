// A tiny path router for the workbench, a single-page app under /app/.
// Caddy serves app/index.html for every /app/* path; this module turns the
// path into {name, params} and keeps the address bar in sync with pushState.
// Pure except for `navigate`, `start` and `href`, which touch `history`/`location`.

export const BASE = "/app";

// Order matters: the first pattern that matches wins. `:name` captures one
// segment; `*rest` captures everything that is left (docs slugs have slashes).
const ROUTES = [
    { name: "workbench", pattern: "/" },
    { name: "prove", pattern: "/prove" },
    { name: "job", pattern: "/prove/:id" },
    { name: "signin", pattern: "/signin" },
    { name: "runs", pattern: "/runs" },
    { name: "run", pattern: "/runs/:id" },
    { name: "proofs", pattern: "/proofs" },
    { name: "files", pattern: "/files" },
    { name: "file", pattern: "/files/:id" },
    { name: "environments", pattern: "/environments" },
    { name: "docs", pattern: "/docs" },
    { name: "doc", pattern: "/docs/*slug" },
    { name: "status", pattern: "/status" },
    { name: "api", pattern: "/api" },
    { name: "projects", pattern: "/projects" },
    { name: "project", pattern: "/projects/:id" },
    { name: "project_public", pattern: "/p/:id" },
];

function compile(pattern) {
    const keys = [];
    const source = pattern
        .split("/")
        .map((part) => {
            if (part.startsWith(":")) { keys.push(part.slice(1)); return "([^/]+)"; }
            if (part.startsWith("*")) { keys.push(part.slice(1)); return "(.+)"; }
            return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("/");
    return { regex: new RegExp(`^${source}/?$`), keys };
}

const COMPILED = ROUTES.map((r) => ({ ...r, ...compile(r.pattern) }));

// "/app/runs/abc" -> {name: "run", params: {id: "abc"}}. Unknown paths fall
// back to the workbench so a typo never shows a blank page; `name` is then
// "notfound" so the shell can say so.
export function match(pathname) {
    let path = pathname.replace(/\/+$/, "") || "/";
    if (path === BASE) path = "/";
    else if (path.startsWith(BASE + "/")) path = path.slice(BASE.length);
    else if (path === "/") path = "/";
    if (path.endsWith("/index.html")) path = path.slice(0, -"/index.html".length) || "/";
    for (const route of COMPILED) {
        const m = route.regex.exec(path);
        if (!m) continue;
        const params = {};
        try {
            route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
        } catch {
            // Malformed percent escapes in a copied link belong on the missing-page route.
            break;
        }
        return { name: route.name, params, path };
    }
    return { name: "notfound", params: {}, path };
}

// The href for a route, e.g. href("run", {id}) -> "/app/runs/<id>".
export function href(name, params = {}) {
    const route = ROUTES.find((r) => r.name === name);
    if (!route) return BASE + "/";
    const path = route.pattern
        .split("/")
        .map((part) => {
            if (part.startsWith(":")) return encodeURIComponent(params[part.slice(1)] ?? "");
            if (part.startsWith("*")) return String(params[part.slice(1)] ?? "").split("/").map(encodeURIComponent).join("/");
            return part;
        })
        .join("/");
    return (BASE + path).replace(/\/+$/, "") + (path === "/" ? "/" : "");
}

// -- the live router ---------------------------------------------------------------

const listeners = new Set();

function notify() {
    const current = match(location.pathname);
    current.search = location.search;
    current.hash = location.hash;
    for (const fn of listeners) fn(current);
}

// Subscribe to route changes; the callback is called at once with the current
// route. Returns an unsubscribe function.
export function start(callback) {
    listeners.add(callback);
    if (listeners.size === 1) window.addEventListener("popstate", notify);
    callback(Object.assign(match(location.pathname), { search: location.search, hash: location.hash }));
    return () => {
        listeners.delete(callback);
        if (!listeners.size) window.removeEventListener("popstate", notify);
    };
}

// Go to a URL within the app. `replace` swaps the current history entry.
export function navigate(url, { replace = false } = {}) {
    if (url === location.pathname + location.search + location.hash && !replace) return;
    history[replace ? "replaceState" : "pushState"](null, "", url);
    notify();
}

// Intercept clicks on in-app links so they don't reload the page. Attach to
// the root element: <div onclick={linkHandler}>.
export function linkHandler(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest?.("a[href]");
    if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href, location.href);
    if (url.origin !== location.origin) return;
    if (!(url.pathname === BASE || url.pathname.startsWith(BASE + "/"))) return;
    if (url.pathname === location.pathname && url.hash && url.search === location.search) return; // in-page anchor
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
}
