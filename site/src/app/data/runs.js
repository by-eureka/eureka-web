// engine_runs queries: the history the gateway writes for signed-in users and
// API-key owners. Read and delete only (RLS); page by (created_at, id).
import { db } from "../../lib/supabase.js";

export const PAGE = 50;
const COLUMNS = "id, created_at, tool, environment, source, key_id, status, error_type, okay, duration_ms, queue_ms, truncated, request_id";

// filters: {tool, environment, outcome, source, from, to, q, keyId}
// outcome: "" | okay | not_okay | user_error | internal_error | error | timeout
function applyFilters(query, filters) {
    if (filters.tool) query = query.eq("tool", filters.tool);
    if (filters.environment) query = query.eq("environment", filters.environment);
    if (filters.source) query = query.eq("source", filters.source);
    if (filters.keyId) query = query.eq("key_id", filters.keyId);
    if (filters.from) query = query.gte("created_at", new Date(filters.from).toISOString());
    if (filters.to) {
        const end = new Date(filters.to);
        end.setUTCDate(end.getUTCDate() + 1); // inclusive calendar day
        query = query.lt("created_at", end.toISOString());
    }
    switch (filters.outcome) {
        case "okay": query = query.eq("okay", true); break;
        case "not_okay": query = query.eq("okay", false); break;
        case "user_error": case "internal_error": query = query.eq("status", filters.outcome); break;
        case "error": query = query.eq("status", "error"); break;
        case "timeout": query = query.eq("error_type", "LeanTimeout"); break;
        default: break;
    }
    if (filters.q) {
        const needle = JSON.stringify("%" + filters.q.replace(/[\\%_]/g, c => "\\" + c) + "%");
        query = query.or(`request->>content.ilike.${needle},request->>formal_statement.ilike.${needle}`);
    }
    return query;
}

async function runPage(filters, before, limit, columns) {
    let query = db.from("engine_runs").select(columns).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
    if (typeof before === "string") query = query.lt("created_at", before);
    else if (before) query = query.or(`created_at.lt.${before.created_at},and(created_at.eq.${before.created_at},id.lt.${before.id})`);
    query = applyFilters(query, filters);
    const { data, error } = await query;
    if (error) throw error;
    return data ?? [];
}

// Pass the last row on the previous page to retain every run at a tied timestamp.
export function listRuns(filters = {}, before = null, limit = PAGE) {
    return runPage(filters, before, limit, COLUMNS);
}

export async function matchingRun(id, filters) {
    const { data, error } = await applyFilters(db.from("engine_runs").select(COLUMNS).eq("id", id), filters).maybeSingle();
    if (error) throw error;
    return data;
}

export async function getRun(id) {
    const { data, error } = await db.from("engine_runs").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}

// Everything matching the filter (for exports), capped.
export async function allRuns(filters = {}, cap = 5000, withBodies = false) {
    const rows = [];
    let before = null;
    while (rows.length < cap) {
        const data = await runPage(filters, before, Math.min(1000, cap - rows.length), withBodies ? "*" : COLUMNS);
        if (!data.length) break;
        rows.push(...data);
        before = data.at(-1);
    }
    return rows;
}

export async function deleteRuns(ids) {
    const { error } = await db.from("engine_runs").delete().in("id", ids);
    if (error) throw error;
}

export async function clearRuns(userId) {
    const { error } = await db.from("engine_runs").delete().eq("user_id", userId);
    if (error) throw error;
}

// Distinct tools/environments seen, for the filter dropdowns (cheap: 500 recent rows).
export async function runFacets() {
    const { data } = await db.from("engine_runs").select("tool, environment").order("created_at", { ascending: false }).limit(500);
    const tools = new Set();
    const environments = new Set();
    for (const r of data ?? []) { if (r.tool) tools.add(r.tool); if (r.environment) environments.add(r.environment); }
    return { tools: [...tools].sort(), environments: [...environments].sort() };
}

// Live inserts for the signed-in user. Returns an unsubscribe function.
export function subscribeRuns(userId, onInsert) {
    const channel = db
        .channel(`engine_runs:${userId}`)
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "engine_runs", filter: `user_id=eq.${userId}` }, (payload) => onInsert(payload.new))
        .subscribe();
    return () => { db.removeChannel(channel); };
}

export function completeRunRequest(run) {
    const request = run?.request;
    if (!request || typeof request !== "object" || Array.isArray(request)) return false;
    if (!run.truncated) return true;
    // The recorder marks the row when either side was shortened. Retain complete requests
    // when only the response was cut. Early recorders could emit a negative omitted count.
    return request._truncated !== true && !Object.values(request).some(value =>
        typeof value === "string" ? /… \[-?\d+ more characters\]$/.test(value) : value?._truncated === true);
}

// Verified proofs: verify_proof runs with okay = true, newest first.
export async function verifiedProofs(limit = 200) {
    const { data, error } = await db
        .from("engine_runs")
        .select("id, created_at, environment, source, duration_ms, truncated, request, response")
        .eq("tool", "verify_proof")
        .eq("okay", true)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(limit);
    if (error) throw error;
    return data ?? [];
}

// Counts for the Proofs page: verify_proof runs, how many okay, this week.
export async function proofCounts() {
    const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
    const [all, okay, week, okayWeek] = await Promise.all([
        db.from("engine_runs").select("id", { count: "exact", head: true }).eq("tool", "verify_proof"),
        db.from("engine_runs").select("id", { count: "exact", head: true }).eq("tool", "verify_proof").eq("okay", true),
        db.from("engine_runs").select("id", { count: "exact", head: true }).eq("tool", "verify_proof").gte("created_at", weekAgo),
        db.from("engine_runs").select("id", { count: "exact", head: true }).eq("tool", "verify_proof").eq("okay", true).gte("created_at", weekAgo),
    ]);
    for (const result of [all, okay, week, okayWeek]) if (result.error) throw result.error;
    return { all: all.count ?? 0, okay: okay.count ?? 0, week: week.count ?? 0, okayWeek: okayWeek.count ?? 0 };
}

// Per-key usage for the API page: rows with source api_key (recent 5000).
export async function keyUsage() {
    const { data, error } = await db
        .from("engine_runs")
        .select("key_id, tool, created_at, status, okay")
        .eq("source", "api_key")
        .order("created_at", { ascending: false })
        .limit(5000);
    if (error) throw error;
    const byKey = new Map();
    for (const r of data ?? []) {
        if (!byKey.has(r.key_id)) byKey.set(r.key_id, { count: 0, last: r.created_at, byTool: {}, errors: 0 });
        const k = byKey.get(r.key_id);
        k.count++;
        k.byTool[r.tool] = (k.byTool[r.tool] ?? 0) + 1;
        if (r.status !== "ok") k.errors++;
    }
    return byKey;
}
