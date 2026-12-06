// Use the site's installed Supabase client and its real PostgREST request builder.
// Only the browser session and the network response are supplied by the test.
import { createRequire, registerHooks } from "node:module";

const require = createRequire(new URL("../site/package.json", import.meta.url));
const { createClient } = require("@supabase/supabase-js");
export const db = createClient("http://127.0.0.1:1", "local-test-only", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (...args) => globalThis.fetch(...args) },
});

export const auth = { session: null };

export async function loadPortalModule(relative) {
    const browserDb = new URL("../site/src/lib/supabase.js", import.meta.url).href;
    const browserStores = new URL("../site/src/app/lib/stores.svelte.js", import.meta.url).href;
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith("supabase.js") && new URL(specifier, context.parentURL).href === browserDb)
                return { url: import.meta.url, shortCircuit: true };
            if (specifier.endsWith("stores.svelte.js") && new URL(specifier, context.parentURL).href === browserStores)
                return { url: import.meta.url, shortCircuit: true };
            return next(specifier, context);
        },
    });
    try { return await import(new URL("../site/src/" + relative, import.meta.url)); }
    finally { hooks.deregister(); }
}

export function transport(t, respond) {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input, "http://127.0.0.1:1");
        const request = { path: url.pathname, query: url.searchParams, method: init?.method ?? "GET",
            headers: new Headers(init?.headers), body: init?.body == null ? null : JSON.parse(init.body), signal: init?.signal };
        requests.push(request);
        return respond(request, requests.length);
    });
    return requests;
}
