// Shared reactive state for the workbench (Svelte 5 runes in a module):
// the session, toasts, preferences, the engine catalogs and the in-memory
// run history of this browser tab. Components import these; nothing here
// renders.
import { db } from "../../lib/supabase.js";
import { getJSON } from "../../lib/engine.js";

// -- session ---------------------------------------------------------------------
// undefined while loading, null when signed out, else the Supabase session.
export const auth = $state({ session: undefined });

let authStarted = false;
export function startAuth() {
    if (authStarted) return;
    authStarted = true;
    db.auth.getSession().then(({ data }) => { auth.session = data.session; });
    db.auth.onAuthStateChange((_event, s) => { auth.session = s; });
}

export async function signOut() {
    await db.auth.signOut();
}

// -- toasts ----------------------------------------------------------------------
export const toasts = $state({ list: [] });
let toastId = 0;

// toast("Saved") or toast("Could not save", {tone: "rose", timeout: 6000}).
export function toast(message, { tone = "zinc", timeout = 3500, action = null } = {}) {
    const id = ++toastId;
    toasts.list.push({ id, message, tone, action });
    if (timeout) setTimeout(() => dismissToast(id), timeout);
    return id;
}
export function dismissToast(id) {
    const i = toasts.list.findIndex((t) => t.id === id);
    if (i >= 0) toasts.list.splice(i, 1);
}

// -- preferences (localStorage) ---------------------------------------------------
const PREF_KEY = "wb.prefs";
function loadPrefs() {
    try { return { ...JSON.parse(localStorage.getItem(PREF_KEY) || "{}") }; } catch { return {}; }
}
export const prefs = $state({
    fontSize: 13,
    wrap: true,
    palette: false,
    environment: "",
    goalsOpen: true,
    problemsOpen: true,
    ...loadPrefs(),
});
export function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify($state.snapshot(prefs))); } catch { /* private mode */ }
}

// -- engine catalogs -------------------------------------------------------------
// tools: {name: spec} from /v1/tools; environments: [] from /v1/environments.
export const catalog = $state({ tools: null, environments: null, full: null, error: "", loading: false });

// Every catalog environment (resident or not) with what it contains, fetched once.
let fullInflight = null;
export function loadFullCatalog() {
    if (catalog.full) return Promise.resolve(catalog.full);
    if (fullInflight) return fullInflight;
    fullInflight = getJSON("/v1/catalog")
        .then((list) => {
            if (!Array.isArray(list)) return [];
            catalog.full = list;
            return catalog.full;
        })
        .catch(() => [])
        .finally(() => (fullInflight = null));
    return fullInflight;
}
// The catalog entry for an environment name, from the available list or the full catalog.
export function environmentInfo(name) {
    if (!name) return null;
    return catalog.environments?.find((e) => e.name === name) ?? catalog.full?.find((e) => e.name === name) ?? null;
}

// One request at a time: callers that arrive while it is in flight wait for the
// same promise (the shell and the workbench both ask at start-up).
let inflight = null;
export function loadCatalog(force = false) {
    if (inflight) return inflight;
    if (catalog.tools && catalog.environments && !force) return Promise.resolve(catalog);
    inflight = fetchCatalog().finally(() => (inflight = null));
    return inflight;
}

export async function projectAnalysisEnvironment(preferred) {
    const { environments, error } = await loadCatalog();
    const selected = environments?.find(env => env.name === preferred)
        ?? environments?.find(env => env.name === prefs.environment);
    if (!selected) throw new Error(error || "No Engine environment is available.");
    return selected.name;
}

async function fetchCatalog() {
    catalog.loading = true;
    catalog.error = "";
    try {
        const [tools, envs] = await Promise.all([getJSON("/v1/tools"), getJSON("/v1/environments")]);
        catalog.tools = tools;
        catalog.environments = Array.isArray(envs) ? envs : [];
        if (!catalog.environments.some((e) => e.name === prefs.environment)) {
            prefs.environment = catalog.environments.find((e) => e.name === "lean-4.33.0")?.name ?? catalog.environments[0]?.name ?? "";
        }
    } catch (error) {
        catalog.error = error.message || String(error);
    } finally {
        catalog.loading = false;
    }
    return catalog;
}

// -- this tab's run history -------------------------------------------------------
// The last 50 results of this session, newest first, for signed-in and
// anonymous users alike. The gateway keeps the durable history (engine_runs).
export const sessionRuns = $state({ list: [] });
let runSeq = 0;

export function rememberRun({ tool, body, source = null, result, error, startedAt, durationMs }) {
    const entry = { id: ++runSeq, tool, body, source, result, error, startedAt, durationMs, environment: body?.environment };
    sessionRuns.list.unshift(entry);
    if (sessionRuns.list.length > 50) sessionRuns.list.length = 50;
    return entry;
}

// -- hand-offs between pages -------------------------------------------------------
// Set before navigating to the workbench so it opens with this request loaded:
// {tool, body} (body includes content/environment). Consumed once.
export const handoff = $state({ request: null });
export function takeHandoff() {
    const r = handoff.request;
    handoff.request = null;
    return r;
}
