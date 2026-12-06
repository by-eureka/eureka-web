// The small client for Eureka Engine, the Lean tools API behind /app/.
// In production Caddy proxies /api/* and /v1/* to the gateway on the same
// origin, so every URL is relative. For development against a gateway running
// elsewhere, set localStorage.engineBase = "http://127.0.0.1:8420".
import { db } from "./supabase.js";

export function base() {
    try { return (localStorage.getItem("engineBase") || "").replace(/\/+$/, ""); } catch { return ""; }
}

// The origin requests go to, for the cURL and Python snippets.
export function origin() {
    return base() || location.origin;
}

// Errors the page shows. `kind` is one of: network, busy (429), http, aborted.
export class EngineError extends Error {
    constructor(kind, message, status) {
        super(message);
        this.kind = kind;
        this.status = status;
    }
}

// Bearer token: the signed-in user's Supabase session. The gateway runs tools
// only for a TACC account (401 without a session); the catalog is open.
async function authHeaders() {
    try {
        const { data } = await db.auth.getSession();
        const token = data.session?.access_token;
        return token ? { Authorization: `Bearer ${token}` } : {};
    } catch {
        return {};
    }
}

async function request(path, init = {}) {
    let response;
    try {
        response = await fetch(base() + path, init);
    } catch (error) {
        if (error?.name === "AbortError") throw new EngineError("aborted", "Cancelled.");
        throw new EngineError("network", "Could not reach the engine. Check your connection and try again.");
    }
    let body = null;
    try {
        body = await response.json();
    } catch (error) {
        if (error?.name === "AbortError") throw new EngineError("aborted", "Cancelled.");
        // A non-JSON error response may still have a useful status or status text.
    }
    if (response.status === 429) {
        throw new EngineError("busy", body?.detail || "Too many active requests. Wait a moment and try again.", 429);
    }
    if (!response.ok) {
        const detail = body?.detail || body?.user_error || body?.error || response.statusText;
        throw new EngineError("http", detail ? `${detail} (HTTP ${response.status})` : `HTTP ${response.status}`, response.status);
    }
    if (body === null) throw new EngineError("http", "The engine sent a response that wasn't JSON.", response.status);
    return body;
}

// GET /v1/tools, /v1/environments, /v1/status.
export function getJSON(path, { signal } = {}) {
    return request(path, { signal, headers: { Accept: "application/json" } });
}

// POST /api/v1/<tool>. Resolves with the tool's JSON (which may be a fatal
// envelope; see `fatal` below) and rejects with an EngineError otherwise.
export async function runTool(tool, body, { signal } = {}) {
    const headers = { "Content-Type": "application/json", Accept: "application/json", ...(await authHeaders()) };
    return request(`/api/v1/${encodeURIComponent(tool)}`, { method: "POST", headers, body: JSON.stringify(body), signal });
}

// AXLE-style fatal results come back as HTTP 200. Returns {kind, title,
// message} for one, or null for a normal result.
export function fatal(result) {
    if (!result || typeof result !== "object") return null;
    if (typeof result.user_error === "string") return { kind: "user", title: "Request problem", message: result.user_error };
    if (typeof result.internal_error === "string") return { kind: "internal", title: "Internal error", message: result.internal_error };
    if (typeof result.error === "string") {
        const type = result.error_type;
        const title = type === "LeanTimeout" ? "Timed out" : type === "LeanResourceExceeded" ? "Out of resources" : "Error";
        return { kind: "error", title, type, message: result.error };
    }
    return null;
}
